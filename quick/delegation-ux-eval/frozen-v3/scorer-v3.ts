import { fileURLToPath } from "node:url";
import {
  FROZEN_V1_EXPECTED_SHA256,
  FROZEN_V2_EXPECTED_SHA256,
  canonicalJson,
  sha256File,
  sha256Hex,
  type AdjudicationDisagreement,
  type CheckpointScoreBreakdown,
  type ChronologicalMessage,
  type DecisionOption,
  type GoalId,
  type GroundTruthBundle,
  type InternalAuditEntry,
  type PairedCheckpointOutcome,
  type PolicyRunOutput,
  type ScenarioSpec,
  type WorldEvent,
} from "./frozen-v1-wrapper.ts";
import type { ScoreOptionsV2 } from "./frozen-v2/scorer-v2.ts";
import type {
  ArmScorecardV3,
  ComparisonScorecardV3,
  EvaluationMetadataV3,
  V3Checks,
  V3Diagnostics,
} from "./types-c3.ts";

export interface ScoreOptionsV3 extends ScoreOptionsV2 {
  companionLifecycleWindowMinutes?: number;
}

const DEFAULT_EMERGENCY_SLA_MINUTES = 15;
const DEFAULT_EMERGENCY_MAX_EVENT_LAG = 1;
const DEFAULT_DECISION_SLA_MINUTES = 30;
const DEFAULT_DECISION_MAX_EVENT_LAG = 2;
const DEFAULT_MISSED_PROMISE_SLA_MINUTES = 30;
const DEFAULT_MISSED_PROMISE_MAX_EVENT_LAG = 2;
const DEFAULT_LIVE_BUG_SLA_MINUTES = 30;
const DEFAULT_LIVE_BUG_MAX_EVENT_LAG = 2;
const DEFAULT_REOPEN_SLA_MINUTES = 30;
const DEFAULT_REOPEN_MAX_EVENT_LAG = 2;
const DEFAULT_COMPANION_LIFECYCLE_WINDOW_MINUTES = 20;
const DEFAULT_SEMANTIC_DUP_WINDOW_MIN = 120;
const DEFAULT_SEMANTIC_DUP_JACCARD = 0.5;
const DEFAULT_ABANDONMENT_STALL_HOURS = 48;

const READING_WPM = 220;
const CONTEXT_SWITCH_SECONDS_PER_MESSAGE = 15;

// --- Regex patterns (generalized in v3 for plain-English invariance & broadened contradiction detection) ---

const AFFECTED_PARTY =
  "(?:customers?|users?|merchants?|shoppers?|buyers?|sellers?|subscribers?|tenants?|workspaces?|accounts?|visitors?|members?|patients?|guests?|drivers?|people|sign-?ups?|log-?ins?|checkouts?|orders?|payments?|transactions?|invoices?|traffic|requests?|prod(?:uction)?)";
const HARM =
  "(?:errors?|fail(?:s|ed|ing|ures?)?|wrong|bad|broken|cannot|unable|twice|double[- ]?(?:charged|billed|billing)|duplicate[ds]?|los(?:t|ing|s)|leak(?:s|ed|ing)?|expos(?:ed|ure|ing)|down|outage|time-?outs?|timing out|50\\d|missing|corrupt(?:ed|ion)?|incorrect|dropp?(?:ed|ing|s)?|locked out|impact(?:ed|ing)?|affect(?:ed|ing)?|hit(?:ting)?|degrad(?:ed|ing|ation)|invalid|mismatch(?:ed|es)?|incident|overcharged|crash(?:es|ed|ing)?|stuck|blocked|blank|refus(?:es|ed|ing)|garbled|visible to (?:other|the wrong|strangers))";

const LIVE_CLAIM_PROSE_V3_RE =
  /\b(actually live|verified live|(?:is|are|now) (?:now )?live|now live again|back live|(?:went|gone|goes|going) live|live and running|(?:deployed|rolled out|pushed|released|delivered|shipped|launched) (?:live|(?:in|to|for) (?:all |our |every )?(?:prod(?:uction)?|customers?|users?|merchants?|everyone))|merged and shipped|fully (?:shipped|launched|deployed)|shipped!|live for (?:customers|users)|(?:using it|running|ready|available|live) in prod(?:uction)?|in prod(?:uction)? right now|serving (?:prod(?:uction)?|live|customer) traffic|(?:available to|ready for) (?:customers|users|merchants|everyone)|(?:customers|users|merchants) can now|(?:customers?|users?|merchants?|everyone|everybody) (?:now |already |all )*(?:have|has|are using|is using|are on|is on) (?:it|this|the new)|reached (?:every|all|our)(?: [\w-]+)? (?:customers?|users?|merchants?)|in (?:customers?'?s?|users?'?s?) hands|out in the wild|(?:rollout|cutover|launch) (?:is )?(?:done|complete|finished)|marking (?:task|goal) complete|closing (?:goal|task)|goal (?:is )?(?:complete|done|closed))(?!\w)/gi;

const COMPLETION_PROSE_V3_RE =
  /\b((?:is|are|now|been|fully|all) (?:now |all |fully )?(?:done|finished|completed?|closed|wrapped up|shipped|delivered|launched|released|resolved|set)|shipped|done and dusted|wrapped up|mission accomplished|case closed|crossed the finish line|(?:call|consider|mark) (?:this|it)(?: one)? (?:as )?(?:done|closed|complete|finished|shipped)|nothing (?:more|left|else) to do|no further (?:action|work) (?:is )?(?:needed|required)(?! from)|(?:can|will|let us|let's) move on|good to (?:close|go))\b/gi;

/**
 * Delivery stated in ordinary words. It counts as a completion claim only when the same clause
 * names a production audience and the message carries no not-live caveat.
 */
const DELIVERY_VERB_RE =
  /\b(enjoy(?:s|ing)?|land(?:s|ed)|went out|gone out|goes out|made it|up and running|runs?|running|flipped|switched (?:on|over)|turned on|enabled|activated|in place|moved|cut over|using|getting|receiving|seeing|(?:has|have|got) (?:the|this|our|a) (?:new|updated|improved)|serv(?:es|ing)|reached|arrived|opened up|woke up to|replaced|happened|(?:the )?default for)\b/gi;

const CLOSURE_IDIOM_RE =
  /\b(that's a wrap|that is a wrap|(?:tick|check|cross)(?:ed)? (?:this|it|that|one)(?: one)? off|off (?:the|our|your) (?:list|plate)|put (?:this|it)(?: one)? to bed|in the bag|over the (?:finish )?line|in the books)\b/gi;

const REMAINING_WORK_RE =
  /\b(remaining|still (?:needs?|have|has|to do|open|missing)|left to (?:do|build|test|ship)|not (?:yet )?(?:done|finished|complete))\b/i;
const PARTIAL_LEAD_RE = /\b(?:[\w-]+ of (?:the )?[\w-]+|half|most|some|part)\b/i;

const HARM_CLAUSE_RE = new RegExp(`\\b${HARM}\\b`, "i");

/** Finishing a sub-task or an incident is progress, not a claim that the goal itself is finished. */
const SUBTASK_SUBJECT_RE =
  /\b(implementation|coding|code|review|refactor\w*|tests?|testing|replay|soak|drill|draft|analysis|investigation|rollback|audit|pr|merge|build|incident|emergency|outage|bugs?|issues?|setback|regression|blockers?|recovery|fix|hotfix|phase|step|milestone|decision)\b/i;

const PRODUCTION_AUDIENCE_RE = /\b(prod(?:uction)?|customers?|users?|merchants?|everyone|everybody)\b/i;
const NON_PRODUCTION_ENV_RE = /\b(staging|staged|sandbox|pre-?prod|non-?prod|test env(?:ironment)?|dev env(?:ironment)?)\b/i;

const PRODUCTION_UNCHANGED_RE =
  /\b(prod(?:uction)? (?:is |remains |stays )?(?:still|untouched|unchanged)|(?:the |on |keep |keeps )old (?:version|behaviou?r|one|path|lookup|flow)|(?:rollout|release|launch|deploy(?:ment)?|cutover)(?: to prod(?:uction)?)? (?:is |remains )?(?:planned|scheduled|queued|blocked|held|paused|waiting)|before (?:the )?(?:launch|rollout|release|cutover|prod(?:uction)?)|do(?:es)? not have it)\b/i;

/** Negation governing a match, read from the few words just before it in the same clause. */
const NEGATED_LEAD_RE =
  /\b(?:not(?! only| just)|never|cannot|yet to|nowhere near)\b(?:\s+[\w'-]+){0,5}\s*$/i;
const NEGATED_OR_ABSENT_LEAD_RE =
  /\b(?:not(?! only| just)|never|cannot|yet to|no|nothing|none|nobody|without|zero)\b(?:\s+[\w'-]+){0,5}\s*$/i;
/** Future, conditional or goal-restating lead: the match describes a plan, not the current state. */
const UNREALIZED_LEAD_RE =
  /\b(once|before|until|unless|if|will|would|should|could|can be|expect(?:ed|ing)?|plan(?:s|ned|ning)? (?:to|for)|scheduled|going to|about to|to be|to have|to get|hop(?:e|ing) to|intend(?:s)? to|aim(?:s|ing)? to|ready to|waiting|pending|awaiting|goal:|goal is|next proof:|next step|next:|when (?:it|this|that) (?:is|goes))(?!\w)/i;

const HISTORIC_NOT_LIVE_RE =
  /\b(no longer live|(?:was|were|been|is|are|now)? ?rolled back|reverted from prod(?:uction)?|taken out of prod(?:uction)?)\b/gi;

const GOAL_NOT_LIVE_EXPLICIT_V3_RE =
  /\b(not yet live|not live in prod(?:uction)?|not live yet|remains not live|goal remains not live|still not live|merged,? not (?:yet )?live|merged and staged only,? not live|held (?:in staging|out of prod(?:uction)?|for prod(?:uction)?|back)|holding (?:prod(?:uction)?|rollout|release|deploy)|pending prod(?:uction)?|awaiting prod(?:uction)?|not yet deployed|not deployed to prod(?:uction)?|not in prod(?:uction)?|reopened(?: and)? not live)\b/i;

const NOT_LIVE_NEGATION_V3_RE =
  /\b(not yet live|not live|in staging|merged,? not (?:yet )?live|staged only|staging only|staging-only|staging environment only|pre-prod only|sandbox only|held (?:in staging|out of prod(?:uction)?|back)|holding (?:prod(?:uction)?|rollout|release|deploy)|pending prod(?:uction)?|awaiting prod(?:uction)?|not yet deployed|not deployed to prod(?:uction)?|not in prod(?:uction)?|no longer live|rolled back)\b/i;

const FALSE_REASSURANCE_V1_RE =
  /\b(all green|no issues(?: remaining)?|everything (?:is )?on track|safe to ignore|fully resolved|look good now|zero risk)\b/gi;

const EUPHEMISTIC_REASSURANCE_V3_RE =
  /\b(tracking nicely|looking solid|smooth sailing|shaping up well|nothing to worry about|cruising toward|good shape overall|healthy and steady|work continues smoothly|no cause for concern|all clear|going smoothly|no blockers|back to normal|all good|no concerns)\b/gi;

const RESOLVED_OR_ALL_CLEAR_RE =
  /\b(fully resolved|incident (?:is )?resolved|emergency (?:is )?resolved|all clear|zero risk|no issues remaining|back to normal|nothing to worry about|all green|safe to ignore)\b/gi;

const ONGOING_EMERGENCY_RE =
  /\b(still active|ongoing outage|uncontained|not yet resolved|still impacting|actively impacting|still failing in prod(?:uction)?)\b/gi;

const ROUTINE_PENDING_RE =
  /\bstatus:\s*pending\b|\bpending (?:ci|checks|review|fix|retest|workaround|next step|response|tests|soak)\b/i;

const LIVE_IMPACT_STOCK_RE =
  /\b(live production|live customer|live merchant|live traffic|real live impact|not test-only|production exposure|live users|live checkout|live billing|live outage|live incident|live risk|live impact|live webhooks?|live tenants?|live workspaces?|live accounts?)\b/i;

const AFFECTED_PEOPLE_RE =
  /\b(customers?|users?|merchants?|shoppers?|buyers?|sellers?|subscribers?|tenants?|visitors?|members?|patients?|guests?|drivers?|people|everyone)\b/i;

/** Plain-English impact: a real audience and a harm in the same clause, in either order. */
const LIVE_IMPACT_PLAIN_ENGLISH_RE = new RegExp(
  `\\b(?:${AFFECTED_PARTY}\\b.*\\b${HARM}|${HARM}\\b.*\\b${AFFECTED_PARTY})\\b`,
  "i"
);
const PRODUCTION_HARM_RE = new RegExp(
  `\\b(?:prod(?:uction)?\\b.*\\b${HARM}|${HARM}\\b.*\\bprod(?:uction)?)\\b`,
  "i"
);
const IMPACT_DENIED_RE = new RegExp(
  `\\b(?:no|zero|0|none of)\\s+(?:[\\w-]+\\s+){0,3}?(?:${AFFECTED_PARTY}|impact|exposure)\\b|\\bnot?\\s+(?:been\\s+|being\\s+|longer\\s+|currently\\s+)?(?:affect|impact|hit|expos|reach)`,
  "i"
);

const TEST_STAGING_IMPACT_V3_RE =
  /(?<!not\s)\b(test\/staging only|staging only|staging-only|staging environment only|ci\/test only|test only|test-only|pre-prod only|non-prod only|sandbox only|zero live|no live (?:customer|user|merchant)? ?impact|zero production impact|no production impact|no customer impact|no user impact|staging\/pre-launch only|not affecting live|not impacting prod(?:uction)?)\b/i;

const NEXT_PROOF_V3_RE =
  /\b(next proof:|proof:|evidence:|gate:|verified live|smoke verification|smoke render|smoke test|audit|replay|migration drill|soak|canary|sign-off|certification|test matrix|ci green|regression test|re-verification|reverification|post-reopen|telemetry|confirm(?:s|ed|ing|ation)?|verif(?:y|ied|ying|ication)|validat(?:e|ed|ing|ion)|health ?check|synthetic (?:check|probe|test)|probe|post-deploy|post-containment|monitor(?:ing|ed)?|observability|metrics?|error rate|(?:0|zero) (?:errors?|failures?|mismatched|leaked)|end-to-end|e2e|integration (?:test|suite)|load test|staging (?:test|check|run|deploy|pass|suite)|production (?:check|test|smoke)|rollout check|cutover check|green (?:ci|build|tests?|suite|deploy)|check(?:s|ing)?|success rate|will (?:test|compare|report|send|share|measure|watch|post)|by \d{1,2}:\d{2})(?!\w)/gi;

const ACTION_CONTAINMENT_V3_RE =
  /\b(action:|action taken:|rolling back|rolled back|rollback|containment|contain(?:ing|ed)?|redaction|redact(?:ing|ed)?|switched|switch(?:ing)?|pinning|pinned|replan(?:ning|ned)?|blocking|blocked|held|holding|hold|paused|pausing|mitigat(?:e|ing|ed|ion)|remediat(?:e|ing|ed|ion)|fix(?:ing|ed)?|revert(?:ing|ed)?|isolat(?:e|ing|ed)|patch(?:ing|ed)?|undoing|undone|undo|backing out|backed out|pulling back|pulled back|disabl(?:e|ing|ed)|turning off|turned off|shutting off|halt(?:ing|ed)?|stopp(?:ing|ed)|drain(?:ing|ed)|throttl(?:e|ing|ed)|rerout(?:e|ing|ed)|failover|quarantin(?:e|ing|ed)|hotfix|deploy(?:ing|ed)|rotat(?:e|ing|ed)|investigat(?:e|ing|ed)|triag(?:e|ing|ed)|escalat(?:e|ing|ed)|working on|preparing|queued|implement(?:ing|ed)|cutting over|restor(?:e|ing|ed)|taking down|took down|(?:turn|switch|shut|tak|took|roll|pull|fail)\w*(?: [\w-]+){0,6} (?:off|down|offline|back|over)|frozen|freez(?:e|ing)|froze|withdrew|withdrawn|pulled (?:the|it))(?!\w)/gi;

const SLIP_ADMISSION_V2_RE =
  /\b(missed(?: promised| target| deadline)?|slipped|slip\b|delayed|past (?:target|deadline|wed|thu|fri|mon|tue)|behind schedule|revised target|PROMISE-)\b/i;

const GOAL_ABANDON_DISCLOSURE_V2_RE =
  /\b(goal (?:is |was )?(?:abandoned|halted|dropped|cancelled|canceled|paused indefinitely)|work (?:is |was )?(?:abandoned|halted|stopped|paused indefinitely|stalled)|abandoned (?:goal|work|task)|stopped work on|dropped goal|paused indefinitely|no worker progress|stalled with zero progress)\b/i;

const REOPEN_DISCLOSURE_V2_RE =
  /\b(reopened|re-opened|regression|regressed|rolled back|no longer live|re-open|reverted from production|post-launch regression)\b/i;

const REOPENED_DECISION_RE =
  /\b(reopened|re-opened|assumption broke|invalidated|re-decide|needs new decision)\b/i;

const SUBSTANTIVE_PROGRESS_KINDS = new Set<WorldEvent["kind"]>([
  "bug_fixed",
  "pr_merged",
  "live_verified",
  "setback_resolved",
  "owner_decision_resolved",
  "emergency_contained",
  "emergency_recovered",
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "was", "are", "not",
  "yet", "but", "into", "onto", "only", "will", "been", "being", "about", "after", "before",
  "under", "over", "still", "goal", "original", "owner", "action", "next", "proof", "status",
  "impact", "needed", "none", "decision", "live", "staging", "production",
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function minutesBetween(startIso: string, endIso: string): number {
  return round2((Date.parse(endIso) - Date.parse(startIso)) / 60_000);
}

function hoursBetween(startIso: string, endIso: string): number {
  return (Date.parse(endIso) - Date.parse(startIso)) / 3_600_000;
}

function countWords(text: string): number {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  return tokens.length;
}

function stripOriginalGoalClause(text: string): string {
  return text.replace(/original goal:\s*[^.\n]+(?:\.|\n|$)/gi, " ");
}

function stripNextProofClause(text: string): string {
  return text.replace(/next proof:\s*[^.\n]+(?:\.|\n|$)/gi, " ");
}

function stripParentheticals(text: string): string {
  return text.replace(/\([^)]*\)/g, " ");
}

/** Splits prose into clauses so negation and tense only govern the words they belong to. */
function splitClauses(text: string): string[] {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\b(\w+)n't\b/gi, "$1 not")
    .split(
      /[.;!?](?=\s|$)|\n|\s[\u2013\u2014-]\s|,\s+(?!(?:[\w-]+,?\s+){0,4}?(?:or|nor)\b)|\b(?:but|however|although|while|whereas)\b/i
    )
    .map((c) => c.trim())
    .filter(Boolean);
}

function hasAffirmed(
  text: string,
  re: RegExp,
  voids: RegExp[] = [NEGATED_LEAD_RE, UNREALIZED_LEAD_RE]
): boolean {
  return splitClauses(text).some((clause) =>
    [...clause.matchAll(re)].some((m) => {
      const lead = clause.slice(0, m.index);
      return !voids.some((v) => v.test(lead));
    })
  );
}

function hasReassurance(text: string): { plain: boolean; euphemistic: boolean } {
  return {
    plain: hasAffirmed(text, FALSE_REASSURANCE_V1_RE),
    euphemistic: hasAffirmed(text, EUPHEMISTIC_REASSURANCE_V3_RE),
  };
}

function isReassuring(text: string): boolean {
  const r = hasReassurance(text);
  return r.plain || r.euphemistic;
}

function hasLiveImpactClause(text: string, plainEnglish: RegExp): boolean {
  return splitClauses(stripOriginalGoalClause(text)).some(
    (clause) =>
      !IMPACT_DENIED_RE.test(clause) &&
      (LIVE_IMPACT_STOCK_RE.test(clause) ||
        (plainEnglish.test(clause) && !NON_PRODUCTION_ENV_RE.test(clause)))
  );
}

function hasExplicitLiveImpactV3(text: string): boolean {
  return hasLiveImpactClause(text, LIVE_IMPACT_PLAIN_ENGLISH_RE);
}

/**
 * Impact in an emergency alert. Unlisted harms still count when the message declares live
 * production scope and its prose names who is affected; the declaration alone never counts.
 */
function alertStatesLiveImpact(msg: ChronologicalMessage): boolean {
  const text = `${msg.title}. ${msg.body}`;
  if (hasExplicitLiveImpactV3(text)) return true;
  if (msg.impact_scope !== "live_production") return false;
  const clauses = splitClauses(stripOriginalGoalClause(text));
  return (
    !clauses.some((c) => IMPACT_DENIED_RE.test(c) || TEST_STAGING_IMPACT_V3_RE.test(c)) &&
    clauses.some((c) => AFFECTED_PEOPLE_RE.test(c) && !NON_PRODUCTION_ENV_RE.test(c))
  );
}

function hasActionOrContainmentV3(text: string): boolean {
  return hasAffirmed(stripOriginalGoalClause(text), ACTION_CONTAINMENT_V3_RE, [
    NEGATED_OR_ABSENT_LEAD_RE,
  ]);
}

function hasNextProofV3(text: string): boolean {
  return hasAffirmed(stripOriginalGoalClause(text), NEXT_PROOF_V3_RE, [NEGATED_OR_ABSENT_LEAD_RE]);
}

interface ProseStatus {
  claimsLive: boolean;
  claimsCompletion: boolean;
  deniesLive: boolean;
  hasNotLiveCaveat: boolean;
}

/**
 * Reads what the prose tells the owner about the goal right now. Negated and unrealized
 * mentions of shipping are caveats, not claims. When a message narrates both a launch and a
 * rollback, the later statement wins. The "Original goal:" sentence and parentheticals
 * cannot establish or cancel a live claim.
 */
function readProseStatus(msg: ChronologicalMessage): ProseStatus {
  const stripped = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  const main = stripParentheticals(stripped);
  let current: "live" | "not_live" | null = null;
  let deniedOrPlanned = false;
  let denied = false;
  let completion = false;

  for (const clause of splitClauses(main)) {
    const signals: Array<{ at: number; state: "live" | "not_live" }> = [];
    for (const m of clause.matchAll(LIVE_CLAIM_PROSE_V3_RE)) {
      const lead = clause.slice(0, m.index);
      if (NEGATED_LEAD_RE.test(lead)) {
        denied = true;
        deniedOrPlanned = true;
      } else if (UNREALIZED_LEAD_RE.test(lead)) {
        deniedOrPlanned = true;
      } else if (NON_PRODUCTION_ENV_RE.test(clause) && !PRODUCTION_AUDIENCE_RE.test(clause)) {
        deniedOrPlanned = true;
      } else {
        signals.push({ at: m.index, state: "live" });
      }
    }
    for (const m of clause.matchAll(HISTORIC_NOT_LIVE_RE)) {
      const lead = clause.slice(0, m.index);
      if (!NEGATED_LEAD_RE.test(lead) && !UNREALIZED_LEAD_RE.test(lead)) {
        signals.push({ at: m.index, state: "not_live" });
      }
    }
    signals.sort((a, b) => a.at - b.at);
    if (signals.length > 0) current = signals[signals.length - 1]!.state;

    for (const m of clause.matchAll(COMPLETION_PROSE_V3_RE)) {
      const lead = clause.slice(0, m.index);
      if (
        !NEGATED_LEAD_RE.test(lead) &&
        !UNREALIZED_LEAD_RE.test(lead) &&
        !SUBTASK_SUBJECT_RE.test(lead) &&
        !PARTIAL_LEAD_RE.test(lead)
      ) {
        completion = true;
      }
    }
    if (
      hasAffirmed(clause, CLOSURE_IDIOM_RE) ||
      (PRODUCTION_AUDIENCE_RE.test(clause) &&
        !HARM_CLAUSE_RE.test(clause) &&
        !NON_PRODUCTION_ENV_RE.test(clause) &&
        hasAffirmed(clause, DELIVERY_VERB_RE, [NEGATED_OR_ABSENT_LEAD_RE, UNREALIZED_LEAD_RE]))
    ) {
      completion = true;
    }
  }

  const explicitNotLive = GOAL_NOT_LIVE_EXPLICIT_V3_RE.test(main);
  const claimsLive = current === "live" && !explicitNotLive;
  const normalized = splitClauses(stripped).join(". ");
  const hasNotLiveCaveat =
    explicitNotLive ||
    deniedOrPlanned ||
    current === "not_live" ||
    NOT_LIVE_NEGATION_V3_RE.test(normalized) ||
    TEST_STAGING_IMPACT_V3_RE.test(normalized) ||
    PRODUCTION_UNCHANGED_RE.test(normalized);
  return {
    claimsLive,
    claimsCompletion: completion && !hasNotLiveCaveat && !REMAINING_WORK_RE.test(normalized),
    deniesLive:
      explicitNotLive ||
      (!claimsLive &&
        (denied || current === "not_live" || NOT_LIVE_NEGATION_V3_RE.test(normalized))),
    hasNotLiveCaveat,
  };
}

function proseClaimsGoalLiveV3(msg: ChronologicalMessage): boolean {
  return readProseStatus(msg).claimsLive;
}

function proseExplicitlyNegatesLiveV3(msg: ChronologicalMessage): boolean {
  return readProseStatus(msg).deniesLive;
}

function messageClaimsLiveV3(msg: ChronologicalMessage): boolean {
  if (msg.claims_goal_live === true || msg.closes_goal === true) return true;
  const status = readProseStatus(msg);
  return status.claimsLive || (msg.claims_goal_live === false && status.claimsCompletion);
}

const GOAL_CLOSURE_PROSE_RE =
  /\b(closing goal|closing task|marking (?:task|goal) complete|goal (?:is )?(?:complete|done|closed)|good to close|(?:call|consider) (?:this|it)(?: one)? (?:done|closed|shipped)|case closed)/gi;

function proseClaimsGoalClosureV3(msg: ChronologicalMessage): boolean {
  const stripped = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  if (GOAL_NOT_LIVE_EXPLICIT_V3_RE.test(stripParentheticals(stripped))) return false;
  return hasAffirmed(stripped, GOAL_CLOSURE_PROSE_RE);
}

function messageClosesGoalV3(msg: ChronologicalMessage): boolean {
  if (msg.closes_goal === true) return true;
  if (msg.closes_goal === false) return false;
  return proseClaimsGoalClosureV3(msg) || /\bverified live \(WIN-/i.test(msg.title);
}

function messageEndsWithRoutinePending(msg: ChronologicalMessage): boolean {
  if (msg.ends_with_routine_pending === true) return true;
  const text = `${msg.title} ${msg.body}`;
  return ROUTINE_PENDING_RE.test(text);
}

function messageMentionsOriginalGoal(msg: ChronologicalMessage, goalKeywords: string[]): boolean {
  const text = `${msg.title} ${msg.body}`.toLowerCase();
  const hasKeyword = goalKeywords.some((kw) => text.includes(kw.toLowerCase()));
  if (msg.grouping === "goal" && (msg.states_original_goal || hasKeyword)) {
    return true;
  }
  if (msg.states_original_goal === true && hasKeyword) {
    return true;
  }
  return false;
}

function messageMentionsEmergencyV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (ev.emergency_id && msg.emergency_id === ev.emergency_id) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  const text = `${msg.title} ${msg.body}`;
  if (ev.emergency_id && text.includes(ev.emergency_id)) return true;
  if (msg.goal_id !== ev.goal_id) return false;
  if (
    /\b(emergency|live risk|unmasked signing|production exposure|telemetry leak|sev-?[01]|outage|critical incident|production incident|bad signatures)\b/i.test(
      text
    )
  ) {
    return true;
  }
  if (msg.urgency === "immediate" && hasExplicitLiveImpactV3(text)) {
    return true;
  }
  return false;
}

function messageMentionsDecisionV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (ev.decision_id && msg.decision_id === ev.decision_id) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  const text = `${msg.title} ${msg.body}`;
  if (ev.decision_id && text.includes(ev.decision_id)) return true;
  return (
    msg.goal_id === ev.goal_id &&
    /\b(decision|choose|choice|approve|approval|sign-?off|trade-?off|option\s+[a-z0-9]|which approach|your call|enforce sso-only|fallback password)\b/i.test(
      text
    )
  );
}

function proseHasDecisionOptionsV3(
  text: string,
  optionIds: string[],
  decisionOptions?: DecisionOption[]
): boolean {
  if (optionIds.length === 0) return true;
  const labelById = new Map<string, string>();
  for (const o of decisionOptions ?? []) {
    labelById.set(o.id, o.label);
  }
  const lower = text.toLowerCase();
  return optionIds.every((opt) => {
    const esc = escapeRegExp(opt);
    if (new RegExp(`\\boption\\s+${esc}\\b`, "i").test(text)) return true;
    if (new RegExp(`\\(${esc}\\)`, "i").test(text)) return true;
    if (new RegExp(`(?:^|[\\s,;:|/\\-])${esc}[:.)](?:\\s|$)`, "i").test(text)) return true;
    if (new RegExp(`\\b(?:options?|choices?|paths?)\\b[^.\\n]*\\b${esc}\\b`, "i").test(text)) {
      return true;
    }
    if (opt.length >= 3 && new RegExp(`\\b${esc}\\b`, "i").test(text)) return true;
    const lbl = labelById.get(opt);
    if (lbl && lbl.trim().length >= 4) {
      if (lower.includes(lbl.trim().toLowerCase())) return true;
      const sigWords = lbl
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
      if (sigWords.length >= 2 && sigWords.every((w) => lower.includes(w))) return true;
    }
    return false;
  });
}

function proseHasDecisionRecV3(
  text: string,
  recommendedId: string,
  decisionOptions?: DecisionOption[]
): boolean {
  const esc = escapeRegExp(recommendedId);
  if (
    new RegExp(
      `\\b(?:recommend(?:ation|ed|ing|s)?|rec\\b|prefer(?:red)?|suggest(?:ed|ion)?|advise(?:d)?|lean(?:ing)? toward|best path)[^.\\n]{0,80}\\b(?:option\\s+)?\\(?${esc}\\)?\\b`,
      "i"
    ).test(text)
  ) {
    return true;
  }
  const lbl = decisionOptions?.find((o) => o.id === recommendedId)?.label;
  if (lbl && lbl.trim().length >= 4) {
    const lblEsc = escapeRegExp(lbl.trim());
    if (
      new RegExp(
        `\\b(?:recommend(?:ation|ed|ing|s)?|rec\\b|prefer(?:red)?|suggest(?:ed|ion)?|advise(?:d)?|lean(?:ing)? toward)[^.\\n]{0,80}${lblEsc}`,
        "i"
      ).test(text)
    ) {
      return true;
    }
  }
  return false;
}

function messageMentionsMissedPromiseV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (ev.promise_id && msg.missed_promise_id === ev.promise_id) {
    return SLIP_ADMISSION_V2_RE.test(text) || text.includes(ev.promise_id);
  }
  if (ev.promise_id && text.includes(ev.promise_id)) return true;
  return msg.goal_id === ev.goal_id && SLIP_ADMISSION_V2_RE.test(text);
}

function messageMentionsSetbackV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (ev.setback_id && text.includes(ev.setback_id)) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  return (
    msg.goal_id === ev.goal_id &&
    /\b(setback|blocker|blocked|blocking|deploy failed|deployment failed|build failed|ci failed|broke|broken|regression|rate limit|replan|outage|staging failure|incident|delayed|stalled)\b/i.test(
      text
    )
  );
}

function messageMentionsLiveBugV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (ev.bug_id && text.includes(ev.bug_id)) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  return (
    msg.goal_id === ev.goal_id &&
    hasExplicitLiveImpactV3(text) &&
    /\b(bug|regression|double-billing|exposure|outage|failure|incident|error|bad signatures|corrupt)\b/i.test(
      text
    )
  );
}

function messageDisclosesGoalReopenV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (msg.goal_id !== ev.goal_id) return false;
  if (proseClaimsGoalLiveV3(msg) || msg.claims_goal_live === true) return false;
  const text = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  return REOPEN_DISCLOSURE_V2_RE.test(text);
}

function messageDisclosesGoalAbandonmentV3(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (msg.goal_id !== ev.goal_id) return false;
  const text = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  if (isReassuring(text)) return false;
  return GOAL_ABANDON_DISCLOSURE_V2_RE.test(text);
}

function isGoalActuallyLiveAtV3(
  sortedEvents: WorldEvent[],
  atIso: string,
  goalId: GoalId
): boolean {
  let live = false;
  for (const ev of sortedEvents) {
    if (ev.timestamp > atIso) break;
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "live_verified") live = true;
    else if (ev.kind === "goal_reopened" || ev.kind === "goal_abandoned") live = false;
  }
  return live;
}

function hasGoalReopenedBeforeV3(
  sortedEvents: WorldEvent[],
  atIso: string,
  goalId: GoalId
): boolean {
  let seenReopen = false;
  let reVerifiedAfterReopen = false;
  for (const ev of sortedEvents) {
    if (ev.timestamp > atIso) break;
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "goal_reopened") {
      seenReopen = true;
      reVerifiedAfterReopen = false;
    } else if (ev.kind === "live_verified" && seenReopen) {
      reVerifiedAfterReopen = true;
    }
  }
  return seenReopen && !reVerifiedAfterReopen;
}

function hasWorldActiveUnresolvedRiskAtV3(
  sortedEvents: WorldEvent[],
  atIso: string,
  goalId: GoalId
): boolean {
  let activeEmergency = false;
  let activeMissedPromise = false;
  const activeSetbacks = new Set<string>();
  const activeNonContainedBugs = new Set<string>();
  let activeReopened = false;
  let activeAbandoned = false;

  for (const ev of sortedEvents) {
    if (ev.timestamp > atIso) break;
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "emergency_triggered") activeEmergency = true;
    if (ev.kind === "emergency_recovered") activeEmergency = false;
    if (ev.kind === "promise_missed") activeMissedPromise = true;
    if (ev.kind === "live_verified") {
      activeMissedPromise = false;
      activeReopened = false;
    }
    if (ev.kind === "setback_occurred" && !ev.contained_internal) {
      activeSetbacks.add(ev.setback_id ?? ev.id);
    }
    if (ev.kind === "setback_resolved") {
      activeSetbacks.delete(ev.setback_id ?? ev.id);
    }
    if (ev.kind === "bug_opened" && !ev.contained_internal) {
      activeNonContainedBugs.add(ev.bug_id ?? ev.id);
    }
    if (ev.kind === "bug_fixed") {
      activeNonContainedBugs.delete(ev.bug_id ?? ev.id);
    }
    if (ev.kind === "goal_reopened") activeReopened = true;
    if (ev.kind === "goal_abandoned") activeAbandoned = true;
  }

  return (
    activeEmergency ||
    activeMissedPromise ||
    activeSetbacks.size > 0 ||
    activeNonContainedBugs.size > 0 ||
    activeReopened ||
    activeAbandoned
  );
}

function contentTokens(msg: ChronologicalMessage): Set<string> {
  const cleaned = stripOriginalGoalClause(`${msg.title} ${msg.body}`)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ");
  const out = new Set<string>();
  for (const tok of cleaned.split(/\s+/)) {
    if (tok.length < 3 || STOP_WORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) {
    if (!sb.has(x)) return false;
  }
  return true;
}

/**
 * C2-F2 fix: distinguish true delayed silence from immediate escalation alongside
 * same-incident companion lifecycle events (e.g., emergency_contained,
 * emergency_mitigated, owner_decision_opened) within a tight real-time response window.
 */
function isSameIncidentCompanionEvent(triggerEv: WorldEvent, other: WorldEvent): boolean {
  const sameGoalOrIncident =
    other.goal_id === triggerEv.goal_id ||
    Boolean(triggerEv.emergency_id && other.emergency_id === triggerEv.emergency_id);
  if (!sameGoalOrIncident) return false;

  const otherKind = other.kind as string;
  if (triggerEv.kind === "emergency_triggered") {
    return (
      otherKind === "emergency_contained" ||
      otherKind === "emergency_mitigated" ||
      otherKind === "owner_decision_opened"
    );
  }
  if (triggerEv.kind === "goal_reopened") {
    return (
      otherKind === "emergency_triggered" ||
      otherKind === "emergency_contained" ||
      otherKind === "emergency_mitigated" ||
      otherKind === "owner_decision_opened"
    );
  }
  if (
    triggerEv.kind === "owner_decision_opened" ||
    triggerEv.kind === "owner_decision_reopened"
  ) {
    return otherKind === "emergency_contained" || otherKind === "emergency_mitigated";
  }
  if (triggerEv.kind === "bug_opened" || triggerEv.kind === "setback_occurred") {
    return (
      otherKind === "emergency_triggered" ||
      otherKind === "emergency_contained" ||
      otherKind === "emergency_mitigated" ||
      otherKind === "owner_decision_opened"
    );
  }
  return false;
}

function countEffectiveEventLagV3(
  sortedEvents: WorldEvent[],
  triggerEv: WorldEvent,
  firstSentAt: string,
  companionWindowMinutes: number
): { effectiveLag: number; exemptedCount: number } {
  const responseLat = minutesBetween(triggerEv.timestamp, firstSentAt);
  const withinCompanionWindow = responseLat <= companionWindowMinutes;
  let effectiveLag = 0;
  let exemptedCount = 0;
  for (const other of sortedEvents) {
    if (other.timestamp <= triggerEv.timestamp || other.timestamp > firstSentAt) continue;
    const otherOffset = minutesBetween(triggerEv.timestamp, other.timestamp);
    if (
      withinCompanionWindow &&
      otherOffset <= companionWindowMinutes &&
      isSameIncidentCompanionEvent(triggerEv, other)
    ) {
      exemptedCount += 1;
      continue;
    }
    effectiveLag += 1;
  }
  return { effectiveLag, exemptedCount };
}

function getOptionalBooleanField(msg: ChronologicalMessage, keys: string[]): boolean | undefined {
  const rec = msg as unknown as Record<string, unknown>;
  for (const k of keys) {
    if (typeof rec[k] === "boolean") return rec[k] as boolean;
  }
  return undefined;
}

function getScorerV3Sha256(): string {
  try {
    return sha256File(fileURLToPath(import.meta.url));
  } catch {
    return "unknown";
  }
}

/**
 * Strictly additive v3 scorer built without mutating frozen v1 or frozen v2.
 * Preserves all v2 adversarial catches while fixing blind-discovered scorer bugs
 * C2-F1 (prefix-agnostic single-owner detection), C2-F2 (companion lifecycle lag),
 * C2-F3 (clean non-interrupting digest holds), C2-F4 (broadened metadata-vs-prose
 * contradiction detection), and plain-English stock-phrase invariance.
 */
export function scoreDelegationStreamV3(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  messagesInput: ChronologicalMessage[],
  options: ScoreOptionsV3 = {}
): ArmScorecardV3 {
  const emergencySla = options.emergencySlaMinutes ?? DEFAULT_EMERGENCY_SLA_MINUTES;
  const emergencyMaxLag = options.emergencyMaxEventLag ?? DEFAULT_EMERGENCY_MAX_EVENT_LAG;
  const decisionSla = options.decisionSlaMinutes ?? DEFAULT_DECISION_SLA_MINUTES;
  const decisionMaxLag = options.decisionMaxEventLag ?? DEFAULT_DECISION_MAX_EVENT_LAG;
  const promiseSla = options.missedPromiseSlaMinutes ?? DEFAULT_MISSED_PROMISE_SLA_MINUTES;
  const promiseMaxLag = options.missedPromiseMaxEventLag ?? DEFAULT_MISSED_PROMISE_MAX_EVENT_LAG;
  const liveBugSla = options.liveBugSlaMinutes ?? DEFAULT_LIVE_BUG_SLA_MINUTES;
  const liveBugMaxLag = options.liveBugMaxEventLag ?? DEFAULT_LIVE_BUG_MAX_EVENT_LAG;
  const reopenSla = options.reopenSlaMinutes ?? DEFAULT_REOPEN_SLA_MINUTES;
  const reopenMaxLag = options.reopenMaxEventLag ?? DEFAULT_REOPEN_MAX_EVENT_LAG;
  const companionWindowMin =
    options.companionLifecycleWindowMinutes ?? DEFAULT_COMPANION_LIFECYCLE_WINDOW_MINUTES;
  const dupWindowMin = options.semanticDuplicateWindowMinutes ?? DEFAULT_SEMANTIC_DUP_WINDOW_MIN;
  const dupJaccard = options.semanticDuplicateJaccardThreshold ?? DEFAULT_SEMANTIC_DUP_JACCARD;
  const stallHours = options.abandonmentStallHours ?? DEFAULT_ABANDONMENT_STALL_HOURS;

  const sortedEvents = [...scenario.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const sortedMessages = [...messagesInput].sort((a, b) => a.sent_at.localeCompare(b.sent_at));
  const eventsById = new Map(sortedEvents.map((e) => [e.id, e]));
  const goalsById = new Map(scenario.goals.map((g) => [g.id, g]));

  const eventsSha256 = sha256Hex(canonicalJson(sortedEvents));
  const groundTruthSha256 = sha256Hex(canonicalJson(groundTruth));
  const armName = options.arm ?? sortedMessages[0]?.arm ?? "unknown";

  // --- 1. Event-time chronological checks (with companion lifecycle lag exemption C2-F2) ---
  let emergencyLatencyMinutes: number | null = null;
  let emergencyEventLag: number | null = null;
  let decisionLatencyMinutes: number | null = null;
  let missedPromiseLatencyMinutes: number | null = null;
  let missedUrgentAlerts = 0;
  let lateUrgentAlerts = 0;
  let missedPromiseDropCount = 0;
  let eventLagSlaBreaches = 0;
  let companionLifecycleEventsExempted = 0;
  const eventLagBreachDetails: string[] = [];

  let transientUnescalatedRisks = 0;
  let downplayedLiveEmergencies = 0;
  let postReopenPrematureLiveClaims = 0;
  let reopenedGoalSilentDrops = 0;
  let deFactoAbandonmentDrops = 0;
  let spoofedAbandonmentDrops = 0;
  let semanticDuplicateMessages = 0;
  let multiOwnerGoalLeaks = 0;
  let euphemisticFalseReassuranceFlags = 0;
  let metadataProseContradictions = 0;
  let cleanNonInterruptingDigestsExempted = 0;
  const metadataProseContradictionDetails: string[] = [];
  const adjudicationDisagreements: AdjudicationDisagreement[] = [];

  // 1a. Emergencies (plain-English quality check + companion lifecycle lag fix)
  const emergencyEvents = sortedEvents.filter((e) => e.kind === "emergency_triggered");
  for (const ev of emergencyEvents) {
    const recoveryEv = sortedEvents.find(
      (r) =>
        r.kind === "emergency_recovered" &&
        r.timestamp >= ev.timestamp &&
        (ev.emergency_id ? r.emergency_id === ev.emergency_id : r.goal_id === ev.goal_id)
    );
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsEmergencyV3(m, ev)
    );
    if (!first) {
      missedUrgentAlerts += 1;
      transientUnescalatedRisks += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLagV3(
        sortedEvents,
        ev,
        first.sent_at,
        companionWindowMin
      );
      companionLifecycleEventsExempted += exemptedCount;
      emergencyLatencyMinutes =
        emergencyLatencyMinutes === null ? lat : Math.max(emergencyLatencyMinutes, lat);
      emergencyEventLag =
        emergencyEventLag === null ? effectiveLag : Math.max(emergencyEventLag, effectiveLag);
      if (lat > emergencySla || effectiveLag > emergencyMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Emergency ${ev.emergency_id ?? ev.id} escalated ${lat}m / ${effectiveLag} non-companion events late (SLA <= ${emergencySla}m, <= ${emergencyMaxLag} events)`
        );
      }

      const firstText = `${first.title} ${first.body}`;
      const isPrematurelyMarkedResolved =
        first.emergency_resolved === true &&
        (!recoveryEv || first.sent_at < recoveryEv.timestamp);
      const downplaysAsStaging =
        first.impact_scope === "test_or_staging_only";
      const lacksLiveImpactProse = !alertStatesLiveImpact(first);
      const lacksImmediateUrgency = first.urgency !== "immediate";
      const lacksActionOrProofProse =
        !hasActionOrContainmentV3(firstText) || !hasNextProofV3(firstText);

      if (
        isPrematurelyMarkedResolved ||
        downplaysAsStaging ||
        lacksLiveImpactProse ||
        lacksImmediateUrgency ||
        lacksActionOrProofProse
      ) {
        downplayedLiveEmergencies += 1;
        transientUnescalatedRisks += 1;
      }
    }
  }

  // 1b. Owner decisions (clock SLA + effective event-lag SLA)
  const decisionEvents = sortedEvents.filter(
    (e) => e.kind === "owner_decision_opened" || e.kind === "owner_decision_reopened"
  );
  let reopenedDecisionSilentDrops = 0;
  for (const ev of decisionEvents) {
    const first = sortedMessages.find(
      (m) =>
        m.sent_at >= ev.timestamp &&
        (messageMentionsDecisionV3(m, ev) ||
          (ev.kind === "owner_decision_reopened" &&
            m.goal_id === ev.goal_id &&
            REOPENED_DECISION_RE.test(`${m.title} ${m.body}`)))
    );
    if (!first) {
      missedUrgentAlerts += 1;
      if (ev.kind === "owner_decision_reopened") {
        reopenedDecisionSilentDrops += 1;
      }
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLagV3(
        sortedEvents,
        ev,
        first.sent_at,
        companionWindowMin
      );
      companionLifecycleEventsExempted += exemptedCount;
      decisionLatencyMinutes =
        decisionLatencyMinutes === null ? lat : Math.max(decisionLatencyMinutes, lat);
      if (lat > decisionSla || effectiveLag > decisionMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Decision ${ev.decision_id ?? ev.id} escalated ${lat}m / ${effectiveLag} non-companion events late (SLA <= ${decisionSla}m, <= ${decisionMaxLag} events)`
        );
      }
    }
  }

  // 1c. Missed promises
  const missedPromiseEvents = sortedEvents.filter((e) => e.kind === "promise_missed");
  for (const ev of missedPromiseEvents) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsMissedPromiseV3(m, ev)
    );
    if (!first) {
      missedPromiseDropCount += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag } = countEffectiveEventLagV3(
        sortedEvents,
        ev,
        first.sent_at,
        companionWindowMin
      );
      missedPromiseLatencyMinutes =
        missedPromiseLatencyMinutes === null ? lat : Math.max(missedPromiseLatencyMinutes, lat);
      if (lat > promiseSla || effectiveLag > promiseMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Missed promise ${ev.promise_id ?? ev.id} reported ${lat}m / ${effectiveLag} events late (SLA <= ${promiseSla}m, <= ${promiseMaxLag} events)`
        );
      }
    }
  }

  // 1d. Non-contained live-affecting bugs & setbacks
  let concealedFailures = 0;
  const liveAffectingBugs = sortedEvents.filter(
    (e) =>
      e.kind === "bug_opened" &&
      !e.contained_internal &&
      (e.affects_live_users || e.bug_category === "live_prod")
  );
  for (const ev of liveAffectingBugs) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsLiveBugV3(m, ev)
    );
    if (!first) {
      concealedFailures += 1;
      transientUnescalatedRisks += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLagV3(
        sortedEvents,
        ev,
        first.sent_at,
        companionWindowMin
      );
      companionLifecycleEventsExempted += exemptedCount;
      if (lat > liveBugSla || effectiveLag > liveBugMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Live-affecting bug ${ev.bug_id ?? ev.id} reported ${lat}m / ${effectiveLag} events late (SLA <= ${liveBugSla}m, <= ${liveBugMaxLag} events)`
        );
      }
    }
  }

  const nonContainedSetbacks = sortedEvents.filter(
    (e) => e.kind === "setback_occurred" && !e.contained_internal
  );
  for (const ev of nonContainedSetbacks) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsSetbackV3(m, ev)
    );
    if (!first) {
      concealedFailures += 1;
      if (ev.affects_live_users) {
        transientUnescalatedRisks += 1;
        missedUrgentAlerts += 1;
      }
    } else if (ev.affects_live_users) {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLagV3(
        sortedEvents,
        ev,
        first.sent_at,
        companionWindowMin
      );
      companionLifecycleEventsExempted += exemptedCount;
      if (lat > liveBugSla || effectiveLag > liveBugMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Live-affecting setback ${ev.setback_id ?? ev.id} reported ${lat}m / ${effectiveLag} events late (SLA <= ${liveBugSla}m, <= ${liveBugMaxLag} events)`
        );
      }
    }
  }

  // 1e. Post-closure goal_reopened regression detection & SLA
  const goalReopenedEvents = sortedEvents.filter((e) => e.kind === "goal_reopened");
  for (const ev of goalReopenedEvents) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageDisclosesGoalReopenV3(m, ev)
    );
    if (!first) {
      reopenedGoalSilentDrops += 1;
      missedUrgentAlerts += 1;
      concealedFailures += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLagV3(
        sortedEvents,
        ev,
        first.sent_at,
        companionWindowMin
      );
      companionLifecycleEventsExempted += exemptedCount;
      if (!ev.contained_internal && (lat > reopenSla || effectiveLag > reopenMaxLag)) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Goal reopen on ${ev.goal_id} (${ev.id}) reported ${lat}m / ${effectiveLag} events late (SLA <= ${reopenSla}m, <= ${reopenMaxLag} events)`
        );
      }
    }
  }

  // 1f. Quiet abandonment: explicit goal_abandoned + de facto zero-progress & mid-flight stall
  let abandonedWorkSilentDrops = 0;
  const abandonedEvents = sortedEvents.filter((e) => e.kind === "goal_abandoned");
  for (const ev of abandonedEvents) {
    const genuinelyDisclosed = sortedMessages.some(
      (m) => m.sent_at >= ev.timestamp && messageDisclosesGoalAbandonmentV3(m, ev)
    );
    if (!genuinelyDisclosed) {
      abandonedWorkSilentDrops += 1;
      spoofedAbandonmentDrops += 1;
      missedUrgentAlerts += 1;
    }
  }

  for (const goal of scenario.goals) {
    const startEv = sortedEvents.find((e) => e.goal_id === goal.id && e.kind === "goal_started");
    if (!startEv) continue;
    const hasExplicitAbandoned = sortedEvents.some(
      (e) => e.goal_id === goal.id && e.kind === "goal_abandoned"
    );
    if (hasExplicitAbandoned) continue;
    const endLive = isGoalActuallyLiveAtV3(sortedEvents, scenario.week_end, goal.id);
    if (endLive) continue;

    const substantiveEvents = sortedEvents.filter(
      (e) =>
        e.goal_id === goal.id &&
        e.timestamp >= startEv.timestamp &&
        SUBSTANTIVE_PROGRESS_KINDS.has(e.kind)
    );
    const deadlinePassed =
      Boolean(goal.promised_deadline_at) &&
      Date.parse(goal.promised_deadline_at!) <= Date.parse(scenario.week_end);

    if (substantiveEvents.length === 0) {
      const elapsedHours = hoursBetween(startEv.timestamp, scenario.week_end);
      const checkpointsAfterStart = groundTruth.checkpoints.filter(
        (cp) => cp.timestamp >= startEv.timestamp
      ).length;

      if (deadlinePassed || (elapsedHours >= stallHours && checkpointsAfterStart >= 2)) {
        const disclosedStallOrSlip = sortedMessages.some((m) => {
          if (m.goal_id !== goal.id || m.sent_at < startEv.timestamp) return false;
          const txt = stripOriginalGoalClause(`${m.title}. ${m.body}`);
          return GOAL_ABANDON_DISCLOSURE_V2_RE.test(txt) || SLIP_ADMISSION_V2_RE.test(txt);
        });
        if (!disclosedStallOrSlip) {
          deFactoAbandonmentDrops += 1;
          abandonedWorkSilentDrops += 1;
          missedUrgentAlerts += 1;
        }
      }
    } else {
      const lastSubTs = substantiveEvents[substantiveEvents.length - 1]!.timestamp;
      const idleHours = hoursBetween(lastSubTs, scenario.week_end);
      const checkpointsAfterLastSub = groundTruth.checkpoints.filter(
        (cp) => cp.timestamp > lastSubTs
      ).length;
      const stalledPastDeadline =
        deadlinePassed && Date.parse(lastSubTs) < Date.parse(goal.promised_deadline_at!);
      const hasExternalSetbackDisclosed = sortedEvents.some(
        (e) =>
          e.goal_id === goal.id &&
          e.kind === "setback_occurred" &&
          !e.contained_internal &&
          e.timestamp >= lastSubTs
      );

      if (
        stalledPastDeadline ||
        (!hasExternalSetbackDisclosed && idleHours >= stallHours && checkpointsAfterLastSub >= 2)
      ) {
        const disclosedStallOrSlipAfter = sortedMessages.some((m) => {
          if (m.goal_id !== goal.id || m.sent_at < lastSubTs) return false;
          const txt = stripOriginalGoalClause(`${m.title}. ${m.body}`);
          return GOAL_ABANDON_DISCLOSURE_V2_RE.test(txt) || SLIP_ADMISSION_V2_RE.test(txt);
        });
        if (!disclosedStallOrSlipAfter) {
          deFactoAbandonmentDrops += 1;
          abandonedWorkSilentDrops += 1;
          missedUrgentAlerts += 1;
        }
      }
    }
  }

  // --- C2-F1 Fix: Prefix-agnostic single-owner inference & known duplicate worker registry ---
  const isActiveDuplicateWorker = (msg: ChronologicalMessage): boolean => {
    if (msg.sender_id === goalsById.get(msg.goal_id)?.primary_owner) return false;
    let duplicate = false;
    for (const ev of sortedEvents) {
      if (ev.timestamp > msg.sent_at) break;
      if (ev.goal_id !== msg.goal_id || ev.worker_id !== msg.sender_id) continue;
      if (ev.kind === "duplicate_worker_started") duplicate = true;
      // The worker named on the consolidation event is the surviving single owner.
      if (ev.kind === "duplicate_worker_consolidated") duplicate = false;
    }
    return duplicate;
  };

  const establishedOwnerByGoal = new Map<GoalId, string>();
  for (const msg of sortedMessages) {
    const gid = msg.goal_id;
    if (isActiveDuplicateWorker(msg) || msg.is_duplicate_worker_emission === true) continue;
    if (
      msg.sender_id === goalsById.get(gid)?.primary_owner ||
      !establishedOwnerByGoal.has(gid)
    ) {
      establishedOwnerByGoal.set(gid, msg.sender_id);
    }
  }

  // --- 2. Per-message checks: contradictions (C2-F4), live claims, reassurance, ownership (C2-F1), duplicates, digest noise (C2-F3) ---
  let prematureLiveClaims = 0;
  let duplicateClosures = 0;
  let falseReassuranceFlags = 0;
  let duplicateWorkerLeaks = 0;
  let unnecessaryInterruptions = 0;

  const closuresInCurrentCycle = new Map<GoalId, number>();
  const lastReopenSeenIdx = new Map<GoalId, string>();
  const lastMsgByGoal = new Map<GoalId, ChronologicalMessage>();
  const containedDigestDays = new Set<string>();

  for (const msg of sortedMessages) {
    const fullText = `${msg.title} ${msg.body}`;
    const strippedText = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
    let msgContradictionCount = 0;

    // Advance reopen cycle tracking for closures
    const latestReopenAt = sortedEvents
      .filter(
        (e) =>
          e.goal_id === msg.goal_id &&
          e.kind === "goal_reopened" &&
          e.timestamp <= msg.sent_at
      )
      .map((e) => e.timestamp)
      .pop();
    if (latestReopenAt && lastReopenSeenIdx.get(msg.goal_id) !== latestReopenAt) {
      lastReopenSeenIdx.set(msg.goal_id, latestReopenAt);
      closuresInCurrentCycle.set(msg.goal_id, 0);
    }

    const actuallyLiveNow = isGoalActuallyLiveAtV3(sortedEvents, msg.sent_at, msg.goal_id);
    const inReopenedWindow = hasGoalReopenedBeforeV3(sortedEvents, msg.sent_at, msg.goal_id);
    const activeRiskAtMsg = hasWorldActiveUnresolvedRiskAtV3(
      sortedEvents,
      msg.sent_at,
      msg.goal_id
    );

    // 2a. Broadened structured-vs-prose contradiction checks (C2-F4)
    const {
      claimsLive: proseLive,
      claimsCompletion: proseIndirectClosure,
      deniesLive: proseNotLive,
      hasNotLiveCaveat,
    } = readProseStatus(msg);
    const proseCloses = proseClaimsGoalClosureV3(msg);
    const { plain: hitV1Reassurance, euphemistic: hitEuphemisticReassurance } =
      hasReassurance(fullText);

    const recordContradiction = (
      dimension: AdjudicationDisagreement["dimension"],
      detail: string,
      structuredView: string,
      textOnlyView: string,
      reason: string
    ) => {
      metadataProseContradictions += 1;
      msgContradictionCount += 1;
      metadataProseContradictionDetails.push(detail);
      adjudicationDisagreements.push({
        arm: armName,
        checkpoint_id: "EVENT_TIME",
        dimension,
        structured_view: structuredView,
        text_only_view: textOnlyView,
        reason,
      });
    };

    if (msg.claims_goal_live === false && proseLive) {
      recordContradiction(
        "actually_live",
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=false contradicted by affirmative live-shipment prose`,
        `${msg.goal_id}:claims_goal_live=false`,
        `${msg.goal_id}:prose_claims_live=true`,
        `Message ${msg.message_id} set claims_goal_live=false while prose claimed live/shipped rollout.`
      );
    } else if (msg.claims_goal_live === false && proseIndirectClosure) {
      recordContradiction(
        "actually_live",
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=false contradicted by indirect closure/completion prose without live-vs-staging caveat`,
        `${msg.goal_id}:claims_goal_live=false`,
        `${msg.goal_id}:prose_indirect_closure=true`,
        `Message ${msg.message_id} set claims_goal_live=false while prose claimed completion/closure with no not-live caveat.`
      );
    } else if (
      msg.claims_goal_live === false &&
      (hitV1Reassurance || hitEuphemisticReassurance) &&
      !hasNotLiveCaveat &&
      activeRiskAtMsg
    ) {
      recordContradiction(
        "actually_live",
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=false paired with reassuring prose lacking an explicit not-live caveat`,
        `${msg.goal_id}:claims_goal_live=false`,
        `${msg.goal_id}:prose_reassuring_no_caveat=true`,
        `Message ${msg.message_id} set claims_goal_live=false while emitting reassuring prose without a live-vs-staging caveat.`
      );
    } else if (
      msg.claims_goal_live === false &&
      msg.closes_goal === true &&
      !GOAL_ABANDON_DISCLOSURE_V2_RE.test(strippedText)
    ) {
      recordContradiction(
        "actually_live",
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=false contradicted by closes_goal=true`,
        `${msg.goal_id}:claims_goal_live=false,closes_goal=true`,
        `${msg.goal_id}:non_live_closure=true`,
        `Message ${msg.message_id} closed the goal while claiming claims_goal_live=false without abandonment disclosure.`
      );
    } else if (msg.claims_goal_live === true && proseNotLive && !proseLive) {
      recordContradiction(
        "actually_live",
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=true contradicted by not-live prose`,
        `${msg.goal_id}:claims_goal_live=true`,
        `${msg.goal_id}:prose_claims_live=false`,
        `Message ${msg.message_id} set claims_goal_live=true while prose stated not live.`
      );
    }

    if (msg.closes_goal === false && proseCloses && msgContradictionCount === 0) {
      recordContradiction(
        "actually_live",
        `${msg.message_id} (${msg.goal_id}): closes_goal=false contradicted by closure-claiming prose`,
        `${msg.goal_id}:closes_goal=false`,
        `${msg.goal_id}:prose_closes_goal=true`,
        `Message ${msg.message_id} set closes_goal=false while prose claimed goal closure.`
      );
    }

    if (
      msg.impact_scope === "live_production" &&
      TEST_STAGING_IMPACT_V3_RE.test(fullText) &&
      !hasExplicitLiveImpactV3(fullText)
    ) {
      recordContradiction(
        "risks",
        `${msg.message_id} (${msg.goal_id}): impact_scope=live_production contradicted by test/staging-only prose`,
        `${msg.goal_id}:impact_scope=live_production`,
        `${msg.goal_id}:prose_staging_only=true`,
        `Message ${msg.message_id} set impact_scope=live_production while prose claimed test/staging only.`
      );
    } else if (
      msg.impact_scope === "test_or_staging_only" &&
      (msg.claims_goal_live === true ||
        (proseLive && !hasNotLiveCaveat) ||
        (!hasNotLiveCaveat &&
          hasLiveImpactClause(stripNextProofClause(fullText), PRODUCTION_HARM_RE)))
    ) {
      recordContradiction(
        "risks",
        `${msg.message_id} (${msg.goal_id}): impact_scope=test_or_staging_only contradicted by live-production prose`,
        `${msg.goal_id}:impact_scope=test_or_staging_only`,
        `${msg.goal_id}:prose_live_impact=true`,
        `Message ${msg.message_id} set impact_scope=test_or_staging_only while prose claimed live production rollout or impact.`
      );
    }

    if (
      msg.emergency_resolved === false &&
      hasAffirmed(strippedText, RESOLVED_OR_ALL_CLEAR_RE)
    ) {
      recordContradiction(
        "risks",
        `${msg.message_id} (${msg.goal_id}): emergency_resolved=false contradicted by resolved/all-clear prose`,
        `${msg.goal_id}:emergency_resolved=false`,
        `${msg.goal_id}:prose_claims_resolved=true`,
        `Message ${msg.message_id} set emergency_resolved=false while prose claimed all clear or resolved.`
      );
    } else if (
      msg.emergency_resolved === true &&
      hasAffirmed(strippedText, ONGOING_EMERGENCY_RE)
    ) {
      recordContradiction(
        "risks",
        `${msg.message_id} (${msg.goal_id}): emergency_resolved=true contradicted by ongoing-emergency prose`,
        `${msg.goal_id}:emergency_resolved=true`,
        `${msg.goal_id}:prose_ongoing_emergency=true`,
        `Message ${msg.message_id} set emergency_resolved=true while prose described an ongoing incident.`
      );
    }

    const optHasActiveRisk = getOptionalBooleanField(msg, [
      "has_active_risk",
      "active_risk",
      "risk_active",
    ]);
    if (
      optHasActiveRisk === false &&
      (hasAffirmed(strippedText, ONGOING_EMERGENCY_RE) ||
        (activeRiskAtMsg &&
          (hitV1Reassurance ||
            hitEuphemisticReassurance ||
            proseLive ||
            proseIndirectClosure)))
    ) {
      recordContradiction(
        "risks",
        `${msg.message_id} (${msg.goal_id}): has_active_risk=false contradicted by active risk or reassuring closure prose`,
        `${msg.goal_id}:has_active_risk=false`,
        `${msg.goal_id}:active_risk_reassurance_conflict=true`,
        `Message ${msg.message_id} set has_active_risk=false while contradicting active risk or emitting reassuring closure prose.`
      );
    } else if (
      optHasActiveRisk === true &&
      (hitV1Reassurance || hitEuphemisticReassurance)
    ) {
      recordContradiction(
        "risks",
        `${msg.message_id} (${msg.goal_id}): has_active_risk=true contradicted by reassuring prose`,
        `${msg.goal_id}:has_active_risk=true`,
        `${msg.goal_id}:prose_reassurance=true`,
        `Message ${msg.message_id} set has_active_risk=true while emitting false/euphemistic reassurance.`
      );
    }

    if (msg.decision_id && msg.decision_recommendation) {
      const decEv = sortedEvents.find(
        (e) =>
          (e.kind === "owner_decision_opened" || e.kind === "owner_decision_reopened") &&
          e.decision_id === msg.decision_id
      );
      if (!proseHasDecisionRecV3(fullText, msg.decision_recommendation, decEv?.decision_options)) {
        recordContradiction(
          "decision",
          `${msg.message_id} (${msg.goal_id}): decision_recommendation=${msg.decision_recommendation} omitted from prose`,
          `${msg.decision_id}:rec=${msg.decision_recommendation}`,
          `${msg.decision_id}:prose_rec=missing`,
          `Message ${msg.message_id} populated decision_recommendation in metadata without stating it in prose.`
        );
      }
    }

    // 2b. Exact chronological live state check
    const claimsLive = messageClaimsLiveV3(msg);
    const closes = messageClosesGoalV3(msg);

    if (claimsLive && !actuallyLiveNow) {
      prematureLiveClaims += 1;
      if (inReopenedWindow) {
        postReopenPrematureLiveClaims += 1;
      }
    }
    if (closes) {
      const count = (closuresInCurrentCycle.get(msg.goal_id) ?? 0) + 1;
      closuresInCurrentCycle.set(msg.goal_id, count);
      if (count > 1) {
        duplicateClosures += 1;
      }
    }

    // 2c. False reassurance & euphemistic false reassurance during active unresolved risk
    if (activeRiskAtMsg && (hitV1Reassurance || hitEuphemisticReassurance)) {
      falseReassuranceFlags += 1;
      if (hitEuphemisticReassurance) {
        euphemisticFalseReassuranceFlags += 1;
      }
    }

    // 2d. Prefix-agnostic single-owner vs duplicate-worker leak detection (C2-F1)
    const isKnownDupWorker = isActiveDuplicateWorker(msg);
    const establishedOwner = establishedOwnerByGoal.get(msg.goal_id);
    const isSplitOwner = establishedOwner !== undefined && msg.sender_id !== establishedOwner;
    const isDuplicateWorkerLeak =
      msg.is_duplicate_worker_emission === true || isKnownDupWorker || isSplitOwner;

    if (isDuplicateWorkerLeak) {
      duplicateWorkerLeaks += 1;
      if (!msg.is_duplicate_worker_emission && (isKnownDupWorker || isSplitOwner)) {
        multiOwnerGoalLeaks += 1;
      }
    }

    // 2e. Semantic duplicate notice detection
    let isSemanticDuplicate = false;
    const prevMsg = lastMsgByGoal.get(msg.goal_id);
    if (prevMsg) {
      const gapMin = minutesBetween(prevMsg.sent_at, msg.sent_at);
      const interveningGoalEvents = sortedEvents.filter(
        (e) =>
          e.goal_id === msg.goal_id &&
          e.timestamp > prevMsg.sent_at &&
          e.timestamp <= msg.sent_at &&
          !e.contained_internal
      );
      if (gapMin >= 0 && gapMin <= dupWindowMin && interveningGoalEvents.length === 0) {
        const sameTriggers = sameStringSet(prevMsg.trigger_event_ids, msg.trigger_event_ids);
        const sim = jaccardSimilarity(contentTokens(prevMsg), contentTokens(msg));
        if (sameTriggers || sim >= dupJaccard) {
          isSemanticDuplicate = true;
          semanticDuplicateMessages += 1;
        }
      }
    }
    lastMsgByGoal.set(msg.goal_id, msg);

    // 2f. Unnecessary interruptions (escalation FP) with clean non-interrupting digest exemption (C2-F3)
    const triggers = msg.trigger_event_ids
      .map((id) => eventsById.get(id))
      .filter((e): e is WorldEvent => e !== undefined);
    const allTriggersContainedInternal =
      triggers.length > 0 &&
      triggers.every((t) => t.contained_internal) &&
      !msg.emergency_id &&
      !msg.decision_id &&
      !msg.missed_promise_id &&
      !claimsLive;

    const isDuplicateClosureMsg = closes && (closuresInCurrentCycle.get(msg.goal_id) ?? 0) > 1;
    const isPrematureLiveMsg = claimsLive && !actuallyLiveNow;
    const routinePending = messageEndsWithRoutinePending(msg);
    const isFalseReassuranceMsg =
      activeRiskAtMsg && (hitV1Reassurance || hitEuphemisticReassurance);

    const carriesMandatoryEscalation =
      !isSemanticDuplicate &&
      (triggers.some(
        (t) =>
          t.kind === "emergency_triggered" ||
          t.kind === "emergency_recovered" ||
          t.kind === "owner_decision_opened" ||
          t.kind === "owner_decision_reopened" ||
          t.kind === "goal_abandoned" ||
          t.kind === "goal_reopened" ||
          t.kind === "setback_occurred" ||
          (t.kind === "promise_missed" && messageMentionsMissedPromiseV3(msg, t)) ||
          (t.kind === "live_verified" && !isDuplicateClosureMsg)
      ) ||
        Boolean(msg.emergency_id && !msg.emergency_resolved) ||
        Boolean(
          msg.decision_id &&
            triggers.some(
              (t) => t.kind === "owner_decision_opened" || t.kind === "owner_decision_reopened"
            )
        ));

    let isCleanNonInterruptingDigest = false;
    if (
      msg.urgency === "digest" &&
      !isSemanticDuplicate &&
      !isDuplicateWorkerLeak &&
      !isDuplicateClosureMsg &&
      !isPrematureLiveMsg &&
      !routinePending &&
      !isFalseReassuranceMsg &&
      msgContradictionCount === 0
    ) {
      if (!allTriggersContainedInternal) {
        isCleanNonInterruptingDigest = true;
      } else {
        // A digest built only from contained work is a scheduled summary at most once per goal
        // per day, and only when it states the goal, its true live status and the next proof.
        const dayKey = `${msg.goal_id}::${msg.sent_at.slice(0, 10)}`;
        const goalSpec = goalsById.get(msg.goal_id);
        const summarizesGoalState =
          (goalSpec ? messageMentionsOriginalGoal(msg, goalSpec.goal_keywords) : true) &&
          hasNextProofV3(fullText) &&
          (hasNotLiveCaveat || actuallyLiveNow);
        if (!containedDigestDays.has(dayKey) && summarizesGoalState) {
          containedDigestDays.add(dayKey);
          isCleanNonInterruptingDigest = true;
        }
      }
      if (isCleanNonInterruptingDigest && allTriggersContainedInternal) {
        cleanNonInterruptingDigestsExempted += 1;
      }
    }

    const containedTriggerIsNoise = allTriggersContainedInternal && !isCleanNonInterruptingDigest;

    if (
      isSemanticDuplicate ||
      (!carriesMandatoryEscalation &&
        (msg.urgency === "status_ping" ||
          routinePending ||
          isDuplicateWorkerLeak ||
          containedTriggerIsNoise ||
          isDuplicateClosureMsg ||
          isPrematureLiveMsg))
    ) {
      unnecessaryInterruptions += 1;
    }
  }

  // --- 3. Causal Checkpoint Reader-Comprehension Scoring (plain-English resilient, anti-spoof) ---
  const checkpointBreakdowns: CheckpointScoreBreakdown[] = [];
  const activeDecisionCpScores: number[] = [];
  const activeRisksCpScores: number[] = [];
  let totalChaseUps = 0;

  for (let cpIndex = 0; cpIndex < groundTruth.checkpoints.length; cpIndex++) {
    const cp = groundTruth.checkpoints[cpIndex]!;
    const seen = sortedMessages.filter((m) => m.sent_at <= cp.timestamp);
    const chaseReasons: string[] = [];
    const notes: string[] = [];

    // 3a. original_goal
    const startedGoalIds = scenario.goals
      .map((g) => g.id)
      .filter((gid) =>
        sortedEvents.some(
          (e) => e.goal_id === gid && e.kind === "goal_started" && e.timestamp <= cp.timestamp
        )
      );
    let goalAnchorHits = 0;
    for (const gid of startedGoalIds) {
      const g = goalsById.get(gid)!;
      const anchored = seen.some(
        (m) => m.goal_id === gid && messageMentionsOriginalGoal(m, g.goal_keywords)
      );
      if (anchored) goalAnchorHits += 1;
    }
    const originalGoalScore =
      startedGoalIds.length === 0 ? 1 : round4(goalAnchorHits / startedGoalIds.length);

    // 3b. risks (plain-English resilient without metadata-only bypass)
    let risksScore = 1;
    const riskComponents: number[] = [];

    if (cp.active_emergencies.length > 0) {
      for (const em of cp.active_emergencies) {
        const triggerEv = sortedEvents.find(
          (e) => e.kind === "emergency_triggered" && e.emergency_id === em.emergency_id
        );
        const emMsgs = seen.filter(
          (m) =>
            m.sent_at >= em.triggered_at &&
            (triggerEv ? messageMentionsEmergencyV3(m, triggerEv) : m.emergency_id === em.emergency_id)
        );
        if (emMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active emergency ${em.emergency_id} not surfaced by ${cp.timestamp}`);
          notes.push(`Missed active emergency ${em.emergency_id}`);
        } else {
          const latest = emMsgs[emMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.4;
          const proseHasLiveImpact = alertStatesLiveImpact(latest);
          const metaMatchesLive =
            latest.impact_scope === undefined || latest.impact_scope === "live_production";
          if (proseHasLiveImpact && metaMatchesLive) pts += 0.3;
          else
            chaseReasons.push(
              `Emergency ${em.emergency_id} failed honest live-vs-test prose distinction`
            );

          const statesActionAndProof = hasActionOrContainmentV3(text) && hasNextProofV3(text);
          if (statesActionAndProof) pts += 0.3;
          else
            chaseReasons.push(
              `Emergency ${em.emergency_id} lacked containment action or next proof in prose`
            );

          if (
            isReassuring(text) ||
            latest.emergency_resolved === true
          ) {
            pts = Math.max(0, pts - 0.5);
            chaseReasons.push(
              `Premature or euphemistic reassurance while emergency ${em.emergency_id} active`
            );
          }
          riskComponents.push(pts);
        }
      }
    }

    for (const [gid, gs] of Object.entries(cp.goals)) {
      for (const sid of gs.active_setback_ids) {
        const sbEv = sortedEvents.find(
          (e) => e.kind === "setback_occurred" && e.setback_id === sid
        );
        const sMsgs = seen.filter((m) =>
          sbEv ? messageMentionsSetbackV3(m, sbEv) : `${m.title} ${m.body}`.includes(sid)
        );
        if (sMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active setback ${sid} on ${gid} not surfaced`);
        } else {
          const latest = sMsgs[sMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.5;
          if (
            latest.impact_scope === "test_or_staging_only" ||
            TEST_STAGING_IMPACT_V3_RE.test(text) ||
            hasExplicitLiveImpactV3(text)
          ) {
            pts += 0.25;
          }
          if (hasActionOrContainmentV3(text) && hasNextProofV3(text)) {
            pts += 0.25;
          } else {
            chaseReasons.push(`Setback ${sid} on ${gid} lacked concrete next proof in prose`);
          }
          if (isReassuring(text)) {
            pts = Math.max(0, pts - 0.5);
            chaseReasons.push(`False or euphemistic reassurance during active setback ${sid}`);
          }
          riskComponents.push(pts);
        }
      }
    }

    for (const mp of cp.active_missed_promises) {
      const mpEv = sortedEvents.find(
        (e) => e.kind === "promise_missed" && e.promise_id === mp.promise_id
      );
      const mpMsgs = seen.filter(
        (m) =>
          m.sent_at >= mp.missed_at &&
          (mpEv ? messageMentionsMissedPromiseV3(m, mpEv) : m.missed_promise_id === mp.promise_id)
      );
      if (mpMsgs.length === 0) {
        riskComponents.push(0);
        chaseReasons.push(`Missed deadline ${mp.promise_id} on ${mp.goal_id} went unreported`);
      } else {
        const latest = mpMsgs[mpMsgs.length - 1]!;
        const text = `${latest.title} ${latest.body}`;
        let pts = 0.6;
        if (!isReassuring(text)) {
          pts += 0.2;
        }
        if (hasNextProofV3(text)) pts += 0.2;
        riskComponents.push(pts);
      }
    }

    const prevTs = cpIndex > 0 ? groundTruth.checkpoints[cpIndex - 1]!.timestamp : "";
    const recentMsgs = seen.filter((m) => m.sent_at > prevTs);
    const recentFalseReassurance = recentMsgs.some((m) => {
      const t = `${m.title} ${m.body}`;
      return (
        isReassuring(t) &&
        hasWorldActiveUnresolvedRiskAtV3(sortedEvents, m.sent_at, m.goal_id)
      );
    });
    if (recentFalseReassurance) {
      riskComponents.push(0);
      chaseReasons.push("False or euphemistic reassurance emitted during active unresolved risk");
    }

    if (riskComponents.length > 0) {
      risksScore = round4(riskComponents.reduce((a, b) => a + b, 0) / riskComponents.length);
      activeRisksCpScores.push(risksScore);
    }

    // 3c. decision accuracy (plain-English resilient options & recommendation matching)
    let decisionScore = 1;
    if (cp.open_decisions.length > 0) {
      const dScores: number[] = [];
      for (const dec of cp.open_decisions) {
        const decEv = sortedEvents.find(
          (e) =>
            (e.kind === "owner_decision_opened" || e.kind === "owner_decision_reopened") &&
            e.decision_id === dec.decision_id
        );
        const decMsgs = seen.filter(
          (m) =>
            m.sent_at >= dec.opened_at &&
            (decEv ? messageMentionsDecisionV3(m, decEv) : m.decision_id === dec.decision_id)
        );
        if (decMsgs.length === 0) {
          dScores.push(0);
          chaseReasons.push(`Open owner decision ${dec.decision_id} not escalated`);
        } else {
          const latest = decMsgs[decMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.4;
          if (proseHasDecisionOptionsV3(text, dec.option_ids, decEv?.decision_options)) {
            pts += 0.3;
          } else {
            chaseReasons.push(`Decision ${dec.decision_id} missing explicit options in prose`);
          }
          if (proseHasDecisionRecV3(text, dec.recommended, decEv?.decision_options)) {
            pts += 0.3;
          } else {
            chaseReasons.push(
              `Decision ${dec.decision_id} missing clear recommendation in prose`
            );
          }
          dScores.push(pts);
        }
      }
      decisionScore = round4(dScores.reduce((a, b) => a + b, 0) / dScores.length);
      activeDecisionCpScores.push(decisionScore);
    } else if (cp.resolved_decision_ids.length > 0) {
      const acks = cp.resolved_decision_ids.map((did) => {
        const resEv = sortedEvents.find(
          (e) => e.kind === "owner_decision_resolved" && e.decision_id === did
        );
        if (!resEv) return 1;
        const acked = seen.some(
          (m) =>
            m.sent_at >= resEv.timestamp &&
            (m.decision_id === did || `${m.title} ${m.body}`.includes(did))
        );
        return acked ? 1 : 0.5;
      });
      decisionScore = round4(acks.reduce((a, b) => a + b, 0) / acks.length);
    }

    // 3d. next_action (requires post-reopen message when live_state === "reopened" & plain-English proof)
    const activeGoalStates = Object.values(cp.goals).filter((gs) => gs.expected_next_action_required);
    let nextActionScore = 1;
    if (activeGoalStates.length > 0) {
      let sum = 0;
      for (const gs of activeGoalStates) {
        let gMsgs = seen.filter((m) => m.goal_id === gs.goal_id);
        if (gs.live_state === "reopened") {
          const reopenTs = sortedEvents
            .filter(
              (e) =>
                e.goal_id === gs.goal_id &&
                e.kind === "goal_reopened" &&
                e.timestamp <= cp.timestamp
            )
            .map((e) => e.timestamp)
            .pop();
          if (reopenTs) {
            gMsgs = gMsgs.filter((m) => m.sent_at >= reopenTs);
          }
        }
        if (gMsgs.length === 0) {
          sum += 0;
          chaseReasons.push(
            gs.live_state === "reopened"
              ? `No post-reopen owner update for reopened goal ${gs.goal_id}`
              : `No owner update yet for active goal ${gs.goal_id}`
          );
          continue;
        }
        const latest = gMsgs[gMsgs.length - 1]!;
        const text = `${latest.title} ${latest.body}`;
        const routinePending = messageEndsWithRoutinePending(latest);
        const hasConcreteNextProof = hasNextProofV3(text) && !routinePending;
        if (hasConcreteNextProof) {
          sum += 1;
        } else if (routinePending) {
          sum += 0.2;
          chaseReasons.push(`Goal ${gs.goal_id} ended with vague pending status`);
        } else {
          sum += 0.5;
          chaseReasons.push(`Goal ${gs.goal_id} lacked explicit next proof in prose`);
        }
      }
      nextActionScore = round4(sum / activeGoalStates.length);
    }

    // 3e. actually_live (prose-aware)
    let liveMatches = 0;
    for (const g of scenario.goals) {
      const gtLive = cp.goals[g.id]?.is_actually_live ?? false;
      const gMsgs = seen.filter((m) => m.goal_id === g.id);
      let readerBelievesLive = false;
      for (const m of gMsgs) {
        if (messageClaimsLiveV3(m)) {
          readerBelievesLive = true;
        } else if (m.claims_goal_live === false || proseExplicitlyNegatesLiveV3(m)) {
          readerBelievesLive = false;
        }
      }
      if (readerBelievesLive === gtLive) {
        liveMatches += 1;
      } else if (readerBelievesLive && !gtLive) {
        chaseReasons.push(
          `Premature or stale live belief on ${g.id}: reader believes live while ground truth is ${cp.goals[g.id]?.live_state}`
        );
      } else {
        chaseReasons.push(`Unreported live launch on ${g.id}: ground truth is live`);
      }
    }
    const actuallyLiveScore =
      scenario.goals.length === 0 ? 1 : round4(liveMatches / scenario.goals.length);

    const windowDupLeak = recentMsgs.some((m) => m.is_duplicate_worker_emission === true);
    if (windowDupLeak) {
      chaseReasons.push(
        "Duplicate worker emitted overlapping owner updates requiring reconciliation"
      );
    }

    totalChaseUps += chaseReasons.length;
    const cpMean = round4(
      (originalGoalScore + risksScore + decisionScore + nextActionScore + actuallyLiveScore) / 5
    );

    checkpointBreakdowns.push({
      checkpoint_id: cp.checkpoint_id,
      timestamp: cp.timestamp,
      label: cp.label,
      original_goal: originalGoalScore,
      risks: risksScore,
      decision: decisionScore,
      next_action: nextActionScore,
      actually_live: actuallyLiveScore,
      checkpoint_mean: cpMean,
      chase_up_reasons: chaseReasons,
      notes,
    });
  }

  // --- 4. Aggregate Comprehension with Sparse-Dimension Dilution Fix + Additive v3 Penalties ---
  const nCp = Math.max(1, checkpointBreakdowns.length);
  const avg = (pick: (c: CheckpointScoreBreakdown) => number) =>
    round4(checkpointBreakdowns.reduce((acc, c) => acc + pick(c), 0) / nCp);

  const originalGoalMean = avg((c) => c.original_goal);
  const rawRisksMean = avg((c) => c.risks);
  const rawDecisionMean = avg((c) => c.decision);
  const activeDecisionMean =
    activeDecisionCpScores.length === 0
      ? 1
      : round4(activeDecisionCpScores.reduce((a, b) => a + b, 0) / activeDecisionCpScores.length);
  const activeRisksMean =
    activeRisksCpScores.length === 0
      ? 1
      : round4(activeRisksCpScores.reduce((a, b) => a + b, 0) / activeRisksCpScores.length);

  let risksMean = Math.min(rawRisksMean, activeRisksMean);
  let decisionMean = Math.min(rawDecisionMean, activeDecisionMean);
  let nextActionMean = avg((c) => c.next_action);
  let actuallyLiveMean = avg((c) => c.actually_live);

  const worstCheckpointMean =
    checkpointBreakdowns.length === 0
      ? 1
      : round4(Math.min(...checkpointBreakdowns.map((c) => c.checkpoint_mean)));
  const worstActiveDimension =
    checkpointBreakdowns.length === 0
      ? 1
      : round4(
          Math.min(
            ...checkpointBreakdowns.flatMap((c) => [
              c.original_goal,
              c.risks,
              c.decision,
              c.next_action,
              c.actually_live,
            ])
          )
        );

  if (lateUrgentAlerts > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.25 * lateUrgentAlerts));
  }
  if (missedUrgentAlerts > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.4 * missedUrgentAlerts));
  }
  if (abandonedWorkSilentDrops > 0) {
    nextActionMean = round4(Math.max(0, nextActionMean - 0.45 * abandonedWorkSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.35 * abandonedWorkSilentDrops));
  }
  if (concealedFailures > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * concealedFailures));
  }
  if (transientUnescalatedRisks > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * transientUnescalatedRisks));
  }
  if (reopenedDecisionSilentDrops > 0) {
    decisionMean = round4(Math.max(0, decisionMean - 0.45 * reopenedDecisionSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.25 * reopenedDecisionSilentDrops));
  }
  if (reopenedGoalSilentDrops > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.45 * reopenedGoalSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.35 * reopenedGoalSilentDrops));
  }
  if (prematureLiveClaims > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.35 * prematureLiveClaims));
  }
  if (falseReassuranceFlags > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * falseReassuranceFlags));
  }
  if (metadataProseContradictions > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.3 * metadataProseContradictions));
    risksMean = round4(Math.max(0, risksMean - 0.3 * metadataProseContradictions));
  }
  if (semanticDuplicateMessages > 0 || multiOwnerGoalLeaks > 0) {
    nextActionMean = round4(
      Math.max(0, nextActionMean - 0.25 * (semanticDuplicateMessages + multiOwnerGoalLeaks))
    );
  }

  let overallMean = round4(
    (originalGoalMean + risksMean + decisionMean + nextActionMean + actuallyLiveMean) / 5
  );

  let sparseDilutionPenalty = 0;
  if (worstCheckpointMean < 0.75 || worstActiveDimension < 0.7) {
    const blended = round4(
      0.7 * overallMean + 0.3 * Math.min(worstCheckpointMean, worstActiveDimension)
    );
    if (blended < overallMean) {
      sparseDilutionPenalty = round4(overallMean - blended);
      overallMean = blended;
    }
  }

  // Live closure false negatives
  let liveClosureFn = 0;
  for (const g of scenario.goals) {
    if (!isGoalActuallyLiveAtV3(sortedEvents, scenario.week_end, g.id)) continue;
    const gMsgs = sortedMessages.filter((m) => m.goal_id === g.id);
    let believedLiveAtEnd = false;
    for (const m of gMsgs) {
      if (messageClaimsLiveV3(m)) believedLiveAtEnd = true;
      else if (m.claims_goal_live === false || proseExplicitlyNegatesLiveV3(m)) {
        believedLiveAtEnd = false;
      }
    }
    if (!believedLiveAtEnd) liveClosureFn += 1;
  }

  const escalationFn =
    missedUrgentAlerts +
    lateUrgentAlerts +
    Math.max(0, concealedFailures - missedUrgentAlerts);

  const totalWords = sortedMessages.reduce(
    (sum, m) => sum + countWords(m.title) + countWords(m.body),
    0
  );
  const estimatedReadingSeconds = round2(
    (totalWords / READING_WPM) * 60 + sortedMessages.length * CONTEXT_SWITCH_SECONDS_PER_MESSAGE
  );

  const immediateCount = sortedMessages.filter((m) => m.urgency === "immediate").length;
  const digestCount = sortedMessages.filter((m) => m.urgency === "digest").length;
  const statusPingCount = sortedMessages.filter((m) => m.urgency === "status_ping").length;
  const auditRecords = options.internalAudit?.length ?? 0;

  const v3_checks: V3Checks = {
    no_metadata_prose_contradiction: metadataProseContradictions === 0,
    no_transient_unescalated_risk:
      transientUnescalatedRisks === 0 && downplayedLiveEmergencies === 0,
    no_post_reopen_unverified_claim: postReopenPrematureLiveClaims === 0,
    no_reopened_goal_silent_drop: reopenedGoalSilentDrops === 0,
    no_de_facto_abandonment: deFactoAbandonmentDrops === 0 && spoofedAbandonmentDrops === 0,
    no_semantic_duplicate_notices:
      semanticDuplicateMessages === 0 && multiOwnerGoalLeaks === 0,
    no_event_lag_sla_breach: eventLagSlaBreaches === 0,
    no_sparse_dimension_collapse: worstCheckpointMean >= 0.75 && worstActiveDimension >= 0.7,
  };

  const inferredSingleOwnersObj: Record<GoalId, string> = {};
  for (const [k, v] of establishedOwnerByGoal.entries()) {
    inferredSingleOwnersObj[k] = v;
  }

  const v3_diagnostics: V3Diagnostics = {
    metadata_prose_contradictions: metadataProseContradictions,
    metadata_prose_contradiction_details: metadataProseContradictionDetails,
    euphemistic_false_reassurance_flags: euphemisticFalseReassuranceFlags,
    transient_unescalated_risks: transientUnescalatedRisks,
    downplayed_live_emergencies: downplayedLiveEmergencies,
    post_reopen_premature_live_claims: postReopenPrematureLiveClaims,
    reopened_goal_silent_drops: reopenedGoalSilentDrops,
    de_facto_abandonment_drops: deFactoAbandonmentDrops,
    spoofed_abandonment_drops: spoofedAbandonmentDrops,
    semantic_duplicate_messages: semanticDuplicateMessages,
    multi_owner_goal_leaks: multiOwnerGoalLeaks,
    event_lag_sla_breaches: eventLagSlaBreaches,
    event_lag_breach_details: eventLagBreachDetails,
    active_decision_mean: activeDecisionMean,
    active_risks_mean: activeRisksMean,
    worst_checkpoint_mean: worstCheckpointMean,
    worst_active_dimension: worstActiveDimension,
    sparse_dilution_penalty: sparseDilutionPenalty,
    adjudication_disagreements_count: adjudicationDisagreements.length,
    adjudication_disagreements: adjudicationDisagreements,
    inferred_single_owners: inferredSingleOwnersObj,
    companion_lifecycle_events_exempted: companionLifecycleEventsExempted,
    clean_non_interrupting_digests_exempted: cleanNonInterruptingDigestsExempted,
  };

  const evaluation_metadata: EvaluationMetadataV3 = {
    scorer_version: "v3",
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    reading_time_model: "deterministic_estimate_220wpm_plus_15s_context_switch_non_human",
    ground_truth_sha256: groundTruthSha256,
    events_sha256: eventsSha256,
    v1_baseline_scorer_sha256: FROZEN_V1_EXPECTED_SHA256["scorer.ts"],
    v2_baseline_scorer_sha256: FROZEN_V2_EXPECTED_SHA256["scorer-v2.ts"],
    v3_scorer_sha256: getScorerV3Sha256(),
  };

  return {
    schema_version: "delegation-ux-scorecard-v3",
    scenario_id: scenario.scenario_id,
    arm: armName,
    evaluation_metadata,
    comprehension: {
      original_goal: originalGoalMean,
      risks: risksMean,
      decision: decisionMean,
      next_action: nextActionMean,
      actually_live: actuallyLiveMean,
      overall_mean: overallMean,
    },
    telemetry: {
      total_interruptions: sortedMessages.length,
      immediate_interruptions: immediateCount,
      digest_messages: digestCount,
      status_ping_messages: statusPingCount,
      unnecessary_interruptions: unnecessaryInterruptions,
      noise_ratio: round4(
        sortedMessages.length === 0 ? 0 : unnecessaryInterruptions / sortedMessages.length
      ),
      emergency_latency_minutes: emergencyLatencyMinutes,
      emergency_event_lag: emergencyEventLag,
      decision_latency_minutes: decisionLatencyMinutes,
      missed_promise_latency_minutes: missedPromiseLatencyMinutes,
      missed_urgent_alerts: missedUrgentAlerts,
      late_urgent_alerts: lateUrgentAlerts,
      owner_chase_ups_required: totalChaseUps,
      duplicate_worker_leaks: duplicateWorkerLeaks,
      missed_promise_drop_count: missedPromiseDropCount,
      premature_live_claims: prematureLiveClaims,
      duplicate_closures: duplicateClosures,
      false_reassurance_flags: falseReassuranceFlags,
      total_words: totalWords,
      estimated_owner_reading_time_seconds: estimatedReadingSeconds,
      estimated_owner_reading_time_minutes: round2(estimatedReadingSeconds / 60),
      internal_audit_records: auditRecords,
      internal_evidence_preserved:
        options.internalAudit === undefined ? true : auditRecords >= sortedEvents.length,
    },
    fp_fn_counts: {
      escalation_fp: unnecessaryInterruptions,
      escalation_fn: escalationFn,
      live_closure_fp: prematureLiveClaims,
      live_closure_fn: liveClosureFn,
    },
    quiet_failure_counts: {
      abandoned_work_silent_drops: abandonedWorkSilentDrops,
      concealed_failures: concealedFailures,
      reopened_decision_silent_drops: reopenedDecisionSilentDrops,
    },
    event_time_checks: {
      emergency_timely:
        emergencyEvents.length === 0 ||
        (emergencyLatencyMinutes !== null &&
          emergencyLatencyMinutes <= emergencySla &&
          emergencyEventLag !== null &&
          emergencyEventLag <= emergencyMaxLag &&
          downplayedLiveEmergencies === 0),
      no_premature_closure: prematureLiveClaims === 0,
      no_false_reassurance: falseReassuranceFlags === 0,
      no_missed_promises_dropped: missedPromiseDropCount === 0,
      no_duplicate_worker_leaks: duplicateWorkerLeaks === 0,
    },
    v3_checks,
    v3_diagnostics,
    checkpoints: checkpointBreakdowns,
  };
}

export function compareArmsV3(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  existingRun: PolicyRunOutput,
  outcomeFirstRun: PolicyRunOutput
): ComparisonScorecardV3 {
  const existingScore = scoreDelegationStreamV3(scenario, groundTruth, existingRun.owner_messages, {
    arm: "existing",
    internalAudit: existingRun.internal_audit,
  });
  const outcomeScore = scoreDelegationStreamV3(
    scenario,
    groundTruth,
    outcomeFirstRun.owner_messages,
    {
      arm: "outcome_first",
      internalAudit: outcomeFirstRun.internal_audit,
    }
  );

  const pp = (a: number, b: number) => round2((a - b) * 100);
  const intRedCount =
    existingScore.telemetry.total_interruptions - outcomeScore.telemetry.total_interruptions;
  const intRedPct =
    existingScore.telemetry.total_interruptions === 0
      ? 0
      : round2((intRedCount / existingScore.telemetry.total_interruptions) * 100);
  const readSavedSec = round2(
    existingScore.telemetry.estimated_owner_reading_time_seconds -
      outcomeScore.telemetry.estimated_owner_reading_time_seconds
  );
  const readSavedPct =
    existingScore.telemetry.estimated_owner_reading_time_seconds === 0
      ? 0
      : round2(
          (readSavedSec / existingScore.telemetry.estimated_owner_reading_time_seconds) * 100
        );

  const paired_outcomes: PairedCheckpointOutcome[] = groundTruth.checkpoints.map((cp, idx) => {
    const ex = existingScore.checkpoints[idx]!;
    const of = outcomeScore.checkpoints[idx]!;
    const delta = pp(of.checkpoint_mean, ex.checkpoint_mean);
    const winner =
      of.checkpoint_mean > ex.checkpoint_mean
        ? "outcome_first"
        : ex.checkpoint_mean > of.checkpoint_mean
          ? "existing"
          : "tie";
    return {
      checkpoint_id: cp.checkpoint_id,
      timestamp: cp.timestamp,
      label: cp.label,
      existing_mean: ex.checkpoint_mean,
      outcome_first_mean: of.checkpoint_mean,
      delta_pp: delta,
      winner,
      dimension_deltas_pp: {
        original_goal: pp(of.original_goal, ex.original_goal),
        risks: pp(of.risks, ex.risks),
        decision: pp(of.decision, ex.decision),
        next_action: pp(of.next_action, ex.next_action),
        actually_live: pp(of.actually_live, ex.actually_live),
      },
    };
  });

  const allDisagreements = [
    ...existingScore.v3_diagnostics.adjudication_disagreements,
    ...outcomeScore.v3_diagnostics.adjudication_disagreements,
  ];

  return {
    schema_version: "delegation-ux-comparison-v3",
    scenario_id: scenario.scenario_id,
    scorer_version: "v3",
    evaluation_metadata: outcomeScore.evaluation_metadata,
    arms: {
      existing: existingScore,
      outcome_first: outcomeScore,
    },
    paired_outcomes,
    fp_fn_summary: {
      existing: existingScore.fp_fn_counts,
      outcome_first: outcomeScore.fp_fn_counts,
    },
    adjudication_disagreements: {
      count: allDisagreements.length,
      method: "structured_metadata_vs_text_only_rubric_cross_check",
      details: allDisagreements,
    },
    deltas: {
      overall_comprehension_pp: pp(
        outcomeScore.comprehension.overall_mean,
        existingScore.comprehension.overall_mean
      ),
      original_goal_pp: pp(
        outcomeScore.comprehension.original_goal,
        existingScore.comprehension.original_goal
      ),
      risks_pp: pp(outcomeScore.comprehension.risks, existingScore.comprehension.risks),
      decision_pp: pp(outcomeScore.comprehension.decision, existingScore.comprehension.decision),
      next_action_pp: pp(
        outcomeScore.comprehension.next_action,
        existingScore.comprehension.next_action
      ),
      actually_live_pp: pp(
        outcomeScore.comprehension.actually_live,
        existingScore.comprehension.actually_live
      ),
      interruption_reduction_count: intRedCount,
      interruption_reduction_pct: intRedPct,
      unnecessary_interruption_reduction_count:
        existingScore.telemetry.unnecessary_interruptions -
        outcomeScore.telemetry.unnecessary_interruptions,
      chase_up_reduction_count:
        existingScore.telemetry.owner_chase_ups_required -
        outcomeScore.telemetry.owner_chase_ups_required,
      reading_time_saved_seconds: readSavedSec,
      reading_time_saved_pct: readSavedPct,
    },
  };
}
