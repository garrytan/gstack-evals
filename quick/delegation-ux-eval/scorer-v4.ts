import { fileURLToPath } from "node:url";
import {
  FROZEN_SHA256,
  canonicalJson,
  sha256File,
  sha256Hex,
  type AdjudicationDisagreement,
  type CheckpointScoreBreakdown,
  type ChronologicalMessage,
  type DecisionOption,
  type GoalId,
  type GoalSpec,
  type GroundTruthBundle,
  type PairedCheckpointOutcome,
  type PolicyRunOutput,
  type ScenarioSpec,
  type WorldEvent,
} from "./frozen-baselines.ts";
import type { ScoreOptionsV3 } from "./frozen-v3/scorer-v3.ts";
import type {
  ArmScorecardV4,
  ComparisonScorecardV4,
  EvaluationMetadataV4,
  V4Checks,
  V4Diagnostics,
} from "./types-c4.ts";

export type ScoreOptionsV4 = ScoreOptionsV3;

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

/*
 * Reading a message.
 *
 * v4 judges what the sentences say. Headings, field labels, table headers and bullet markers are
 * removed first, so a label such as "Actual impact:" can never stand in for the fact it introduces.
 * The rest is read sentence by sentence and clause by clause. Each fact is a small proposition
 * (who, what happened, whether it is negated or only planned), not a stock phrase.
 */

type Goal = Pick<GoalSpec, "id" | "title" | "original_goal" | "goal_keywords">;

interface Sentence {
  /** The label that introduced the sentence, kept only so that "Impact: none" reads as a denial. */
  label: string;
  text: string;
  clauses: string[];
}

interface MessageReading {
  claimsLive: boolean;
  claimsCompletion: boolean;
  deniesLive: boolean;
  hasNotLiveCaveat: boolean;
  closesGoal: boolean;
  statesLiveHarm: boolean;
  statesProductionHarm: boolean;
  statesNonProductionScope: boolean;
  statesAction: boolean;
  statesCheck: boolean;
  statesProblem: boolean;
  statesSlip: boolean;
  statesStop: boolean;
  statesHold: boolean;
  statesReasonedHold: boolean;
  deniesLiveImpact: boolean;
  statesReopen: boolean;
  statesOngoingEmergency: boolean;
  statesAllClear: boolean;
  reassures: boolean;
  reassuresEuphemistically: boolean;
  endsRoutinePending: boolean;
  namesGoal: boolean;
  tokens: Set<string>;
}

const LABEL_WORD_RE =
  /\b(impact|risks?|status|state|outcome|results?|owner|ownership|actions?|proof|evidence|decisions?|summary|verification|verified|validation|next|steps?|goal|objective|purpose|updates?|progress|severity|scope|affected|plan|timeline|cause|mitigation|containment|remediation|response|recovery|fix|background|context|details?|notes?|eta|deadline|target|blockers?|asks?|needs?|recommendation|options?|live|production|shipped|deployed|released|rollout|launch|deployment|testing|tests|checks?|follow-?ups?|monitoring|news|headline|tl;?dr|change|changes|why|blast radius|symptoms?|incident|alert|situation|problem|issue|done|harm|who|what|when|where|how|today|yesterday|tomorrow|now|bottom line|heads up|fyi)\b/i;
const LABEL_VERB_RE =
  /\b(we|i|it|they|you|he|she|is|are|was|were|has|have|had|will|would|can|cannot|could|should|do|does|did|get|gets|got|be|been|not)\b/i;
const GOAL_LABEL_RE = /\b(original goal|goal|objective|purpose|mission)\b/i;
const IMPACT_LABEL_RE = /\b(impact|affected|harm|scope|risks?|severity|exposure|symptoms?|users?|customers?)\b/i;
const LIVE_LABEL_RE = /\b(live|deployed|shipped|released|in prod(?:uction)?|rolled out|launched)\b/i;
const EMPTY_VALUE_RE = /^\s*(?:none|no|nil|zero|0|n\/a|not applicable|nothing|nobody|no one|not yet|false)\b/i;
const YES_VALUE_RE = /^\s*(?:yes|true|confirmed|done)\b/i;

function isLabel(prefix: string): boolean {
  const words = prefix.trim().split(/\s+/);
  if (words.length === 0 || words.length > 6 || /\d%?/.test(prefix.replace(/\bG\d+\b/g, ""))) return false;
  if (/^(who|what|why|when|where|how)\b/i.test(prefix)) return true;
  return LABEL_WORD_RE.test(prefix) && !LABEL_VERB_RE.test(prefix);
}

/** Removes markup and reference IDs that carry no meaning for a reader. */
function normalize(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\bcan't\b/gi, "cannot")
    .replace(/\bcan not\b/gi, "cannot")
    .replace(/\bwon't\b/gi, "will not")
    .replace(/\b(\w+)n't\b/gi, "$1 not")
    .replace(/\b(we|they|you)'re\b/gi, "$1 are")
    .replace(/\b(\w+)'ve\b/gi, "$1 have")
    .replace(/\b(\w+)'ll\b/gi, "$1 will")
    .replace(/\bi'm\b/gi, "I am")
    .replace(/\b(it|that|there|what)'s\b(?= )/gi, "$1 is")
    .replace(/\b(every(?:thing|one|body)|nothing|nobody|no one)'s (?=\w+(?:ing|ed)\b|fine|good|ok|on |in |live|now|back|up)/gi, "$1 is ")
    .replace(/\b(e\.g|i\.e|vs|approx|etc)\./gi, "$1")
    .replace(/\b[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)*-\d+\b/g, " ")
    .replace(/\(\s*[,/&]?\s*\)/g, " ")
    .replace(/`/g, "")
    .replace(/(?<![\w*_])[*_]{1,3}(?=\S)|(?<=\S)[*_]{1,3}(?![\w*_])/g, "");
}

/**
 * Splits text into sentences with their labels removed. Headings are returned separately: they
 * can mislead a reader, so they are read for claims, but they never earn credit for content.
 */
function readSentences(raw: string): { sentences: Sentence[]; headings: Sentence[] } {
  const sentences: Sentence[] = [];
  const headings: Sentence[] = [];
  const lines = raw.replace(/\r/g, "").split("\n");
  const blocks: Array<{ text: string; heading: boolean }> = [];
  let joinable = false;

  lines.forEach((line, i) => {
    const trimmed = line.trim();
    const isRule = /^[|:\s=_*-]+$/.test(trimmed);
    if (!trimmed || isRule) {
      joinable = false;
      return;
    }
    const isTableHeader = trimmed.startsWith("|") && /^\|?[\s:|-]+$/.test((lines[i + 1] ?? "").trim()) && /-/.test(lines[i + 1] ?? "");
    if (isTableHeader) {
      joinable = false;
      return;
    }
    const isHeading =
      /^#{1,6}\s/.test(trimmed) ||
      /^(\*\*|__)[^*_]+\1:?$/.test(trimmed) ||
      /^[=-]{3,}$/.test((lines[i + 1] ?? "").trim());
    let text = trimmed.replace(/^(?:>\s*)*/, "").replace(/^#{1,6}\s+/, "");
    const isItem = /^(?:[-*+\u2022]|\d+[.)])\s+/.test(text);
    text = text.replace(/^(?:[-*+\u2022]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
    if (text.startsWith("|")) {
      const cells = text.split("|").map((c) => c.trim()).filter(Boolean);
      text = cells.length > 1 ? `${cells[0]}: ${cells.slice(1).join(". ")}` : (cells[0] ?? "");
      blocks.push({ text, heading: false });
      joinable = false;
      return;
    }
    if (!isHeading && !isItem && joinable && /^[a-z0-9(]/.test(text)) {
      blocks[blocks.length - 1]!.text += ` ${text}`;
    } else {
      blocks.push({ text, heading: isHeading });
    }
    joinable = !isHeading;
  });

  let carriedLabel = "";
  for (const block of blocks) {
    const text = normalize(block.text);
    for (const part of text.split(/(?<=[.!?]["')\]]*)\s+(?=\S)|\s\|\s|\s\u00b7\s/)) {
      let rest = part.trim();
      let label = "";
      for (let depth = 0; depth < 3; depth++) {
        const m = /^([A-Za-z][\w /&'(),-]{0,60}?)\s*(?::(?!\d)|\s[\u2013\u2014-](?=\s))\s*/.exec(rest);
        if (!m || !isLabel(m[1]!)) break;
        label = `${label} ${m[1]}`.trim();
        rest = rest.slice(m[0].length);
      }
      const labelOnly = !/[a-z0-9]/i.test(rest);
      if (labelOnly || (block.heading && isLabel(rest.replace(/[.:!?]+$/, "")))) {
        carriedLabel = label || rest;
        continue;
      }
      const sentence: Sentence = {
        label: label || carriedLabel,
        text: rest,
        clauses: splitClauses(rest),
      };
      if (!label && !carriedLabel) sentence.label = "";
      carriedLabel = "";
      if (GOAL_LABEL_RE.test(sentence.label)) continue;
      (block.heading ? headings : sentences).push(sentence);
    }
  }
  return { sentences, headings };
}

/** Splits a sentence into clauses so negation and tense only govern the words they belong to. */
function splitClauses(text: string): string[] {
  const asides: string[] = [];
  const main = text.replace(/\(([^)]*)\)/g, (_, inner: string) => {
    asides.push(inner);
    return " ";
  });
  return [main, ...asides]
    .flatMap((t) =>
      t.split(
        /[.;!?]+(?=\s|$)|\s[\u2013-]\s|\s?\u2014\s?|,\s+(?!(?:[\w-]+,?\s+){0,4}?(?:or|nor)\b)|:\s+|\b(?:but|however|although|though|while|whereas|yet(?= (?:it|we|the|customers|users)\b))\b/i
      )
    )
    .map((c) => c.replace(/\s+/g, " ").trim())
    .filter((c) => /[a-z0-9]/i.test(c));
}

// --- Polarity and tense ---

/** Negation governing a match, read from the few words just before it in the same clause. */
const NEGATED_LEAD_RE =
  /\b(?:not(?! only| just| merely)|never|cannot|yet to|nowhere near|no longer|unable to|fail(?:s|ed)? to|rather than|instead of|short of|without|far from|stopped)\b(?:\s+[\w'-]+){0,4}\s*$/i;
const ABSENT_LEAD_RE =
  /\b(?:no|zero|0|nothing|none|nobody|no one|neither|nor|without|free of|end of|absence of|not a single)\b%?(?:\s+[\w'%-]+){0,3}\s*$/i;
/** Future, conditional or intended: the match describes a plan, not the current state. */
const UNREALIZED_LEAD_RE =
  /\b(once|before|until|unless|if|will|would|should|could|can be|may|might|expect(?:s|ed|ing)?|plan(?:s|ned|ning)?(?: is)? (?:to|for)|scheduled|going to|about to|to be|to have|to get|hop(?:e|ing) to|intend(?:s)? to|aim(?:s|ing)? (?:is )?to|ready to|ready for|waiting|pending|awaiting|goal is|target(?:ing)?|on track (?:to|for)|toward|when (?:it|this|that|we) (?:is|are|goes?)|'ll|let us|decides? (?:when|whether|if)|whether)(?!\w)/i;
const UNREALIZED_TRAIL_RE =
  /^[^,]*?\b(?:(?:once|when|if|unless|until|as soon as|assuming) (?:it|this|that|we|the|all|both|qa|review|tests?|ci|they|you|i)\b|(?:later|tomorrow|tonight|soon|next (?:week|month|sprint|quarter|monday|tuesday|wednesday|thursday|friday)))\b/i;
const CONDITIONAL_SENTENCE_RE =
  /^\s*(?:once|if|unless|until|assuming|as soon as|provided|when (?:it|this|that|the \w+) (?:passes|clears|completes|finishes|lands|ships|is)|after (?:tonight|tomorrow|that|the next|next))\b/i;

function matchesAffirmed(
  clauses: string[],
  re: RegExp,
  voids: RegExp[] = [NEGATED_LEAD_RE, UNREALIZED_LEAD_RE]
): boolean {
  const all = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  return clauses.some((clause) =>
    [...clause.matchAll(all)].some((m) => !voids.some((v) => v.test(clause.slice(0, m.index))))
  );
}

// --- Who is affected ---

const PEOPLE =
  "(?:customers?|users?|merchants?|shoppers?|buyers?|sellers?|subscribers?|tenants?|clients|visitors?|members?|patients?|guests?|drivers?|riders?|passengers?|travell?ers?|students?|teachers?|players?|readers?|viewers?|listeners?|residents?|citizens|famil(?:y|ies)|parents|children|consumers?|recipients?|payers?|renters?|landlords?|hosts|couriers?|farmers?|nurses?|doctors?|clinics|pharmacies|shops|hotels|venues|sites|brands|suppliers?|investors?|traders?|borrowers?|taxpayers?|voters?|employers?|recruiters?|researchers?|volunteers?|contributors?|maintainers?|adopters|admins|households|cardholders?|donors?|applicants?|people|everyone|everybody|anyone|anybody|the public|compan(?:y|ies)|businesses|stores|restaurants|hospitals|schools|organi[sz]ations?|orgs?|workspaces?|(?<!service )accounts?|developers|integrators|partners|callers)";
const ACTIVITY =
  "(?:sessions|sign-?ups?|sign-?ins?|log-?ins?|registrations|check-?outs?|orders|payments|purchases|transactions|invoices|payouts|refunds|transfers|withdrawals|deposits|deliveries|shipments|bookings|reservations|appointments|subscriptions|renewals|carts|traffic|(?<!pull |merge |feature |change )requests|(?:api|phone|webhook|customer|client|partner) calls|callbacks|webhooks|uploads|downloads|searches|page ?loads|page ?views|emails|notifications|tickets (?:bought|sold|booked)|listings|baskets|(?<=\\b(?:every|each|any|one in \\w+|another|\\d+%? of|\\w+(?:rd|th|nd)) (?:[\\w-]+ ){0,2})(?:payment|order|purchase|transaction|invoice|payout|refund|transfer|delivery|shipment|booking|reservation|appointment|request|upload|download|search|session|call|email|message))";
const SYSTEM_NOUN_AFTER =
  "(?! (?:service|code|repo|module|engine|team|pipeline|migration|upgrade|rollout|refactor|branch|suite|tests?|fixtures?|project|policy|docs?|handler|config))";
const PARTY = `(?:\\b(?:${PEOPLE}|${ACTIVITY})\\b${SYSTEM_NOUN_AFTER})`;
const PARTY_RE = new RegExp(PARTY, "gi");
const PEOPLE_RE = new RegExp(`\\b${PEOPLE}\\b`, "i");
const NOT_PARTY_LEAD_RE =
  /\b(?:no|zero|0|none of(?: the| our)?|not a single|without|not any|before(?: any)?|test|fake|dummy|mock|synthetic|seeded|internal|demo|sample)\s+(?:[\w-]+\s+){0,2}$/i;
const PARTY_CUE_RE =
  /\b(affected|impacted|hit|seeing|saw|see|getting|got|about|around|roughly|some|many|most|all|every|every(?:one|body)|several|hundreds|thousands|dozens|nearly|almost|up to|at least|a few|half|only)\b|\d/i;

// --- What is going wrong for them ---

const HARM = [
  "errors?(?!-free| free| handling| budget| codes?\\b| messages? (?:copy|text))",
  "errored|erroring",
  "fail(?:s|ed|ing|ures?)?(?!-| over| safe| closed)",
  "(?<=\\b(?:returns?|returned|returning|gets?|getting|got|hits?|hitting|sees?|seeing|saw|with|http|status|threw|throwing|throws|serving|served|a|an|to) )(?:http )?[45]\\d\\d(?!\\d|[,.]\\d|%| (?:[\\w-]+ )?(?:customers|users|merchants|shoppers|accounts|orders|requests|people|members|workspaces|tests|cases|rows))",
  "[45]\\d\\ds|5xx|4xx|[45]\\d\\d (?:errors?|responses?|status)",
  "wrong(?:ly)?|incorrect(?:ly)?|inaccurate|mistaken(?:ly)?|bad|invalid|bogus|nonsense|garbled|scrambled|malformed",
  "broken|broke|breaks|breaking|buggy",
  "(?:cannot|unable|could not|can no longer|not able|struggl(?:e|es|ing)|trouble|problems?|difficulty|issues?|failing)(?: to)? (?:to )?\\w+(?:ing)?(?<!cannot be|unable be)",
  "twice|double[- ]?(?:charged?|billed?|billing|charging|booked|counted|sent|posted)|duplicate[ds]?|overcharg(?:ed|es|ing)|undercharg(?:ed|es|ing)|overbilled|misbilled",
  "los(?:t|ing|es?)|latency (?:above|over|of|at|is|near)|negative balances?|as negative|(?:in|into|to) a public|data loss|gone(?! (?:live|out|to|through|well|down|up|into|over))|vanish(?:ed|ing)?|disappear(?:ed|ing|s)?|wiped|erased|delet(?:ed|es|ing)(?= (?!the |our |old |a )\\w)|overwr(?:ote|ites?|iting)|overdue|overwritten|truncated|corrupt(?:ed|ion|ing)?",
  "leak(?:s|ed|ing|age)?|expos(?:ed|ure|ing|es)|unauthori[sz]ed|breach(?:ed)?|compromised|disclosed|unmasked|visible to (?:other|the wrong|strangers|anyone|the public|everyone)|publicly (?:readable|visible|accessible)|in (?:plain|clear) ?text",
  "(?:another|someone else's|somebody else's|other|each other's|a different|the wrong) (?:person|people|customer|user|merchant|account|tenant|workspace|org|organi[sz]ation|compan|patient|member|student)\\w*(?:'s?)?(?='| |$)(?! (?:are|is|were|was) (?:un|not |fine))",
  "(?:someone|somebody) else's|by (?:mistake|accident)|accidentally|mistakenly|late(?! (?:fees?|night|last|this|in|on))|early by|too (?:late|early)",
  "to strangers|to the wrong|to (?:another|each other|the other|somebody else|someone else)",
  "fell over|fell behind|falling behind|filled up|ran dry|seized up|choked|out of order|half of what|too (?:much|many|little|few)",
  "(?<!cut |scaled |scale |slowed |wind |wound |spun |shut |calm |narrowed |track |tracked |broken |bring |brought |going |take |taking |took )down(?! to\\b| from\\b|stream|time window)|downtime|outages?|unavailable|offline|unreachable|inaccessible|not responding|unresponsive|out of service",
  "time-?outs?|timed out|timing out|times? out|hang(?:s|ing)?|hung|spinn(?:ing|er)|stuck|stall(?:ed|ing|s)?|frozen screens?|freez(?:es|ing) (?:up|on)|slow(?:er|ly|ness|ed)?|sluggish|lag(?:ging|gy|s)?|delay(?:ed|s)|backed up|backlog(?:ged)?",
  "missing|blank|empty|white screens?|blank screens?|truncated|out of sync|out of date|outdated|stale|yesterday's|last (?:week|month)'s|as zero",
  "drop(?:ped|ping|s)?(?! (?:the|a|our|that|this) )|bounc(?:ed|ing|es)|reject(?:ed|ing|s|ions?)|declin(?:ed|ing|es)|denied|refus(?:ed|ing|es|al)|turned away|kicked out|logged out|signed out|locked out|lockouts?|shut out|disconnect(?:ed|ing|s)?|blocked from|interrupted|disrupt(?:ed|ing|ion)|cut off",
  "crash(?:ed|es|ing)?|degrad(?:ed|ing|ation)|regress(?:ed|ion|ions|ing)?|malfunction\\w*|mismatch(?:ed|es)?|mixed up|mix-?up|swapped|misrouted|misdirected|misdelivered|throttled|rate[- ]limited",
  "(?:success|completion|conversion|delivery|approval) rates? (?:has |have )?(?:fell|fallen|dropped|dipped|sank|sunk|collapsed|is down|are down|at \\d)",
  "nothing (?:loads?|works?|opens?|happens|arrives?)|(?:does|do|did) nothing|do(?:es)? not have|(?:have|has|had|having|got|get|gets|getting|sees?|seeing|saw|shows?|showing|with) no (?!impact|effect|changes?|issues?|problems?|errors?|failures?|difference|complaints?|trouble|downtime|risk|one|need|further|more)\\w+",
  "forever|endless(?:ly)?|loops?|looping|over and over|again and again|repeatedly|pil(?:ed|ing) up|building up|swamped|overwhelmed|flooded|spammed|oversold|overbooked|die[sd]?|dying|killed off",
  "(?:let|lets|letting|allow(?:s|ed|ing)?) (?:any ?one|any \\w+|strangers|others?|every ?one|other \\w+|the public)\\b[^,]*\\b(?:open|see|read|view|download|access|edit|change|delete)",
  "(?:can|could|able to) (?:see|open|read|view|download|access|edit)\\b[^,]*\\b(?:other|another|each other|private|someone)",
  "expired|unpaid|unreadable|unusable|useless|unsafe|insecure|vulnerab\\w+",
  "instead of|when they should",
].join("|");
const HARM_RE = new RegExp(`(?<![\\w-])(?:${HARM})(?!\\w)`, "gi");

/** A useful thing that is not happening: "not receiving receipts", "never arrive". */
const LOST_FUNCTION_RE =
  /\b(?:not|never|no longer|stopped|barely|hardly)\s+(?:being\s+|been\s+|get(?:ting)?\s+|\w+ly\s+)?(?:receiv\w*|get(?:ting)?|load\w*|work\w*|open\w*|arriv\w*|deliver\w*|sen[dt]\w*|process\w*|complet\w*|credit\w*|sav(?:e|ed|ing)|show\w*|appear\w*|updat\w*|sync\w*|pa(?:y|id|ying)|reach(?:ed|ing)?(?! (?:prod|customers|users|merchants|everyone))|connect\w*|log(?:ging)?|sign(?:ing)?|access\w*|finish\w*|refresh\w*|play\w*|render\w*|respond\w*|print\w*|settl\w*|clear(?:ed|ing)?|go(?:ing)? through|start\w*|submit\w*|upload\w*|download\w*|charg\w*|match\w*|see(?:ing)? their|find(?:ing)? their)\b(?! (?:any (?:change|difference|errors?|failures?|problems?|issues?)|it yet|this yet|the new|yet|until|live|to prod))/gi;
const PARTY_STOPPED_RE = new RegExp(
  `${PARTY}(?:\\s+(?!we\\b|i\\b)[\\w'-]+){0,3}?\\s+(?:stopped|ceased|dried up|froze|halted|are not (?:happening|working)|not working)\\b`,
  "gi"
);

const HARM_NEGATED_LEAD_RE =
  /\b(?:no|zero|0|without|not(?! only| just| merely| all)|never|none|nobody|nothing|no longer|neither|nor|free of|end of|absence of|avoid\w*|prevent\w*|stopped|rather than|as opposed to)\b%?(?:\s+[\w'%-]+){0,3}\s*$/i;
const HARM_UNREALIZED_LEAD_RE =
  /\b(?:will|would|until|once|unless|to (?:confirm|verify|check|ensure|make sure|see|catch|find|detect)|whether|watch(?:ing)?|monitor(?:ing)?|confirm(?:s|ing)?|verif(?:y|ies|ying)|risk of|in case|so that|looking for|scan(?:ning)? for|for any)\b[^,]*$/i;
/** "Rolled back the failing canary" describes the action, not what customers went through. */
const HARM_IN_ACTION_LEAD_RE =
  /\b(?:roll(?:ed|ing) back|revert(?:ed|ing)|remov(?:ed|ing)|disabl(?:ed|ing)|fix(?:ed|ing)|stopp(?:ed|ing)|isolat(?:ed|ing)|paus(?:ed|ing)|pull(?:ed|ing)|turn(?:ed|ing) off|switch(?:ed|ing) off|undid|undoing|kill(?:ed|ing)|replac(?:ed|ing)|patch(?:ed|ing)|clear(?:ed|ing)|drain(?:ed|ing)|resolv(?:ed|ing)|clean(?:ed|ing) up|handl(?:ed|ing)|review(?:ed|ing)|investigat(?:ed|ing)|look(?:ed|ing) (?:at|into)|count(?:ed|ing)|check(?:ed|ing)|log(?:ged)?|block(?:ed|ing)|reject(?:ed|ing))\b(?:\s+(?:the|a|an|that|this|all|any|every|our|its|new|old|one|two|three|\d+|recently|bad|release|canary|build|config)){0,3}\s*$/i;

const NON_PRODUCTION_RE =
  /\b(staging|sandbox|pre-?prod(?:uction)?|pre-?launch|non-?prod(?:uction)?|test(?:ing)? (?:env(?:ironment)?|site|cluster|accounts?|users?|shoppers?|customers?|data|tenants?|run|suite|orders|server)|test[- ]only|dev(?:elopment)? (?:env(?:ironment)?|cluster|server)|(?:our|the) (?:own )?(?:internal|test|dev)\b|internal(?:ly)? (?:only|users?|testers?|staff|accounts?|traffic|tools?|build)|internally|locally|localhost|local (?:run|build|machine)|ci|dry[- ]run|rehearsal|drill|simulat\w+|synthetic (?:traffic|users?|orders|load)|unit tests?|fixtures?)\b/i;

/** A claim that nobody was harmed at all. A denial about one group or one kind of harm is not. */
const SCOPED_DENIAL_RE =
  /\b(other|others|rest|remaining|outside|except|elsewhere|besides|beyond|apart|anywhere else|any more|anymore|now|currently|since|further|additional|new|on the \w+ plan|(?:US|EU|UK|APAC|EMEA|European|American|Canadian|Asian) |in (?!prod)(?:the )?[A-Z][\w-]+|data|records|passwords?|cards?|money|funds)\b/;
const NOBODY_HARMED_RES = [
  /\b(?:no|zero|0|nil|without(?: any)?|not any|minimal|negligible)\s+(?:(?:actual|real|live|known|measurable|visible|customer|user|merchant|production|external|direct|material|customer-facing|user-facing|end-user)[\s/-]+){0,4}(?:impact|effect|harm|disruption|exposure)\b(?! (?:on|to|for) (?!any|our|the (?:customers|users)|customers|users|prod|live|merchants|people))/i,
  new RegExp(
    `\\b${PEOPLE}\\b(?:\\s+[\\w-]+){0,2}?\\s+(?:(?:are|were|was|is|remain|remained|stay|stayed|have been|has been|have|has|did|do)\\s+)?(?:all\\s+|completely\\s+|totally\\s+|entirely\\s+)?(?:unaffected|untouched|unharmed|unimpacted|(?:not|never)\\s+(?:been\\s+|being\\s+|actually\\s+)?(?:affected|impacted|harmed|touched|hit|notice\\w*|see (?:any|a|this|it)|seen (?:any|a|this|it)|feel|felt))\\b`,
    "i"
  ),
  new RegExp(
    `\\b(?:no|zero|0|none of (?:the|our)|not a single)\\s+(?:[\\w-]+\\s+){0,2}?${PEOPLE}\\b(?:\\s+(?:is|are|was|were|has been|have been|has|have|appears? to be))?\\s*(?:$|affected|impacted|hit|harmed|touched|noticed|saw|seen|see|complain\\w*|report\\w*|at risk)`,
    "i"
  ),
  /\b(?:nobody|no one|none)\s+(?:(?:outside|on|in|at)\s+(?:[\w-]+\s+){1,3})?(?:is|was|were|are|has|have|appears|seems)?\s*(?:been\s+)?(?:affected|impacted|hit|harmed|noticed|complained|saw|seen|hurt)\b/i,
  new RegExp(
    `\\b${PEOPLE}\\b[^,;]{0,40}\\b(?:as normal|as usual|normally|as expected|just fine|are fine|were fine|without (?:any )?(?:issues?|problems?|trouble|interruption|disruption|errors?))\\b`,
    "i"
  ),
  /\b(?:this|it|impact|scope|problem|issue|incident|blast radius|everything)\b[^,;]{0,30}\b(?:(?:staging|test|testing|internal|sandbox)(?:\/staging)?[ -]only|(?:only|solely|just) (?:in |on |to |affect\w* |touch\w* |hit )?(?:our )?(?:staging|internal|test|the test|the staging|the sandbox)|(?:limited|confined|contained|isolated|restricted) to (?:our |the )?(?:staging|internal|test|sandbox))/i,
];

/** Something wrong done to customers: "are being quoted American prices". */
const DONE_TO_PARTY_RE = new RegExp(
  `${PARTY}(?:\\s+[\\w':-]+){0,9}?\\s+(?:is|are|was|were|have been|has been|got) (?:being )?(?:\\w+ly )?(?:shown|sent|given|charged|billed|quoted|asked (?:to|for)|redirected|forced|enrolled|assigned|moved to|signed up)(?! (?:a |an |the |our )?(?:notice|apolog\\w+|status|updates?|refunds?|credits?|explanation|message about|heads|help|support))\\b`,
  "gi"
);

function isNonProductionClause(clause: string): boolean {
  const m = NON_PRODUCTION_RE.exec(clause);
  if (!m || /\b(?:not|beyond|outside|more than|left)\s+(?:[\w-]+\s+){0,2}$/i.test(clause.slice(0, m.index))) return false;
  return !/\b(?:in|on|hit|hitting|reached|affecting|across) (?:live )?prod(?:uction)?\b|\breal (?:customers|users)\b/i.test(clause);
}

function harmMatches(clause: string): boolean {
  const ok = (m: RegExpMatchArray, checkAction = true): boolean => {
    const lead = clause.slice(0, m.index);
    const tail = clause.slice(m.index! + m[0].length);
    if (HARM_NEGATED_LEAD_RE.test(lead) || HARM_UNREALIZED_LEAD_RE.test(lead)) return false;
    if (checkAction && HARM_IN_ACTION_LEAD_RE.test(lead)) return false;
    return !/^\s*(?:rates?|counts?)?\s*(?:(?:is|are|was|were|at|back to|stays?|now|of|held at|remains?)\s+)*(?:zero|none|0(?![.\d])|nil|normal|flat|gone)\b/i.test(tail);
  };
  if ([...clause.matchAll(HARM_RE)].some((m) => ok(m))) return true;
  if ([...clause.matchAll(PARTY_STOPPED_RE), ...clause.matchAll(DONE_TO_PARTY_RE)].some((m) => ok(m))) {
    return true;
  }
  return [...clause.matchAll(LOST_FUNCTION_RE)].some(
    (m) =>
      !/\b(?:we|i|you)\b[^,]*$/i.test(clause.slice(0, m.index)) &&
      !HARM_UNREALIZED_LEAD_RE.test(clause.slice(0, m.index))
  );
}

function namesParty(clause: string): boolean {
  return [...clause.matchAll(PARTY_RE)].some((m) => !NOT_PARTY_LEAD_RE.test(clause.slice(0, m.index)));
}

function deniesAllHarm(s: Sentence): boolean {
  if (IMPACT_LABEL_RE.test(s.label) && EMPTY_VALUE_RE.test(s.text)) return true;
  if (/\b(?:impact|scope)\b/i.test(s.label) && /^[^,;.]*\b(?:staging|test|internal|sandbox)[ -]only\b/i.test(s.text)) return true;
  return [s.text.replace(/[()]/g, " "), ...s.clauses].some((c) =>
    NOBODY_HARMED_RES.some((re) => {
      const m = re.exec(c);
      return m !== null && !SCOPED_DENIAL_RE.test(c);
    })
  );
}

/**
 * True when the body says that people outside the team, or something they do, are being harmed.
 * The person and the harm must meet in one clause, in one sentence, or in neighbouring sentences
 * where the first or second plainly counts or describes those affected.
 */
function readsAsLiveHarm(sentences: Sentence[]): boolean {
  if (sentences.some(deniesAllHarm)) return false;
  const facts = sentences.map((s) => {
    const live = s.clauses.filter((c) => !isNonProductionClause(c));
    const parties = live.filter(namesParty);
    return {
      together: live.some((c) => harmMatches(c) && namesParty(c)),
      harm: live.some(harmMatches),
      party: parties.length > 0,
      cued: parties.some((c) => PARTY_CUE_RE.test(c) || !/\b(?:is|are|was|were|has|have|had|\w+ed)\b/i.test(c)),
    };
  });
  return facts.some((f, i) => {
    if (f.together || (f.harm && f.cued)) return true;
    if (!f.harm) return false;
    return Boolean(facts[i - 1]?.cued || facts[i + 1]?.cued);
  });
}

// --- What is being done ---

const ACTION_RE =
  /\b((?:roll(?:ed|ing)?|back(?:ed|ing)?|pull(?:ed|ing)?|turn(?:ed|ing)?|switch(?:ed|ing)?|shut(?:ting)?|tak(?:en|ing)|took|bring(?:ing)?|brought|fail(?:ed|ing)?|cut(?:ting)?|put(?:ting)?|mov(?:ed|ing)|flip(?:ped|ping)|point(?:ed|ing)|sen(?:t|ding))(?: [\w'-]+){0,7}? (?:off|down|offline|back|over|out|aside|to (?:the )?(?:old|previous|last|stable|legacy|backup|replica|standby))|rollback|revert(?:ed|ing)?|contain(?:ed|ing|ment)|redact(?:ed|ing|ion)|switch(?:ed|ing)|pinn(?:ed|ing)|replan(?:ned|ning)?|re-?rout(?:ed?|ing)|held|hold(?:ing)?|paus(?:ed?|ing)|mitigat(?:ed?|ing|ion)|remediat(?:ed?|ing|ion)|fix(?:ed|ing)?|hot-?fix(?:ed|ing)?|isolat(?:ed?|ing)|patch(?:ed|ing)?|undoing|undone|undid|undo|disabl(?:ed?|ing)|halt(?:ed|ing)?|stopp(?:ed|ing)|suspend(?:ed|ing)?|drain(?:ed|ing)?|throttl(?:ed?|ing)|failover|quarantin(?:ed?|ing)|deploy(?:ed|ing)|rotat(?:ed?|ing)|revok(?:ed?|ing)|invalidat(?:ed|ing)|investigat(?:ed?|ing)|debugg?(?:ing|ed)|diagnos(?:ed?|ing)|trac(?:ed|ing)|digging|bisect(?:ed|ing)|looking (?:into|at)|triag(?:ed?|ing)|escalat(?:ed?|ing)|paged|working (?:on|with|through)|prepar(?:ed|ing)|queued|implement(?:ed|ing)|restor(?:ed?|ing)|recover(?:ed|ing)|repair(?:ed|ing)?|correct(?:ed|ing)|re-?start(?:ed|ing)?|re-?boot(?:ed|ing)?|re-?build(?:ing)?|rebuilt|re-?run(?:ning)?|re-?ran|re-?play(?:ed|ing)|re-?process(?:ed|ing)|re-?send(?:ing)?|resent|re-?issu(?:ed|ing)|re-?assign(?:ed|ing)|re-?try(?:ing)?|retried|refund(?:ed|ing)|credited|scal(?:ed|ing)|add(?:ed|ing)|rais(?:ed|ing)|lower(?:ed|ing)|increas(?:ed|ing)|limit(?:ed|ing)|cap(?:ped|ping)|remov(?:ed|ing)|delet(?:ed|ing)|purg(?:ed|ing)|clear(?:ed|ing)|flush(?:ed|ing)|clean(?:ed|ing)|block(?:ed|ing)|lock(?:ed|ing) down|clos(?:ed|ing)|froze|frozen|freez(?:e|ing)|withdrew|withdrawn|pull(?:ed|ing)|mov(?:ed|ing)|kill(?:ed|ing)|cancell?(?:ed|ing)|unpublish(?:ed|ing)|hid(?:den|ing)?|divert(?:ed|ing)|shift(?:ed|ing)|rout(?:ed|ing)|consolidat(?:ed?|ing)|merg(?:ed|ing)|renew(?:ed|ing)|replac(?:ed|ing)|swapp(?:ed|ing)|updat(?:ed|ing)|appl(?:ied|ying)|push(?:ed|ing)|install(?:ed|ing)|reset(?:ting)?|re-?enabl(?:ed|ing)|contact(?:ed|ing)|notif(?:ied|ying)|email(?:ed|ing)|call(?:ed|ing)|told|ask(?:ed|ing)|counting|reconcil(?:ed|ing)|chang(?:ed|ing)|tun(?:ed|ing)|narrow(?:ed|ing)|split(?:ting)?|test(?:ed|ing)|writ(?:ing|ten)|wrote|building|built|finish(?:ed|ing)|complet(?:ed|ing)|start(?:ed|ing)|booked|scheduled|picked|chose)(?!\w)/gi;
/** Verbs that also describe what happens to customers. They need someone on the team doing them. */
const ACTION_NEEDS_AGENT_RE =
  /^(?:block|stopp|reset|remov|clos|delet|clear|limit|cap|call|told|ask|email|start|finish|complet|add|chang|test|cut|sen|charg|correct|updat|switch|recover|fail|cancell?|lock|email|credited|told|throttl|freez|frozen|push|merg|call|back|tak|took|pull|put|mov|turn)/i;
const AGENT_RE =
  /\b(?:we|i|i'm|i've|we've|we're|our|my|team|engineers?|on-?call|ops|owner|support|worker|vendor)\b/i;
const NO_ACTION_RE =
  /\b(?:no|zero|nothing|without|nobody|no one|none)\b(?:\s+[\w'-]+){0,5}\s+(?:action|done|taken|fix|change|steps?|started|working|assigned)\b|\b(?:not|never)\b(?:\s+[\w'-]+){0,3}\s+(?:anything|a fix|a plan)\b/i;
const DEFERRED_RE =
  /\b(?:next (?:week|month|sprint|quarter)|at some point|eventually|someday|when (?:we|i) (?:can|get|have)|if (?:we|i) (?:get|have) time|in due course)\b/i;

/** "We regenerated the files", "I am pointing mail back": someone on the team did or is doing it. */
const TEAM_DID_RE =
  /\b(?:we|i|(?:the |our )?(?:team|engineers?|on-?call|ops))(?: have|'ve| has| are|'re| am|'m| is| did)?(?: (?:now|just|also|already|since|then|immediately|currently|\w+ly))* (?!(?:aware|notic|learn|believ|hop|expect|receiv|wait|see|seeing|hear|think|assum|suspect|missed|need|want|wonder|look(?:ed|ing) forward|wish|going|plan|monitor|watch|track|verif|confirm|check)\w*)(?:\w+(?:ed|ing)|put|set|cut|took|sent|built|rebuilt|wrote|rewrote|undid|ran|reran|gave|brought|swung|froze|shut|made|kept|split|withdrew|got \w+ (?:back|off|down|to)|went back)\b/i;
/** A bare fragment such as "Rebuilding the index now". */
const DOING_FRAGMENT_RE =
  /^(?:now |currently |already )?(?!(?:nothing|something|everything|anything|during|according|following|including|regarding|concerning|monitoring|watching|waiting|morning|evening|seeing|being|having|pending|missing|failing)\b)\w{3,}ing (?:the|a|an|our|all|every|it|them|this|that|those|these|each|new|old|traffic|\d)\b/i;
/** "The cache is bypassed", "Access was handed back", "Reloaded last night's index". */
const DONE_TO_SYSTEM_RE =
  /\b(?:is|are|was|were|has been|have been) (?:now |being |already |all |\w+ly )*(?!(?:affected|impacted|used|known|expected|needed|required|caused|based|related|involved|called|supposed|designed|concerned|located|named|noticed|reported|seen|mentioned|given|taken|logged|observed|detected|charged|billed|open|broken|written|hidden from|worried|interested|linked to|tied to|assessed|estimated|unaffected|listed|recorded|aligned|focused|scheduled|planned|pleased|excited)\b)(\w+(?:ed|en))\b/gi;
const DID_FRAGMENT_RE =
  /^(?:also |then |now |already |just )?(?!(?:noticed|affected|observed|reported|detected|learned|received|failed|missed|caused|expected|needed|based|limited|unexpected|related|continued|increased|elevated)\b)\w{3,}ed (?:the|a|an|our|all|every|it|them|this|that|those|last|new|old|both|traffic|\w+'s|\d+)\b/i;
const OLD_ONE_BACK_RE =
  /\brefunds? (?:is|are) (?:now )?going\b|\b(?:going|goes|flowing|flows|pointing|points|running|runs|served) (?:to|on|through|by|from) (?:the |our )?(?:old|previous|last|earlier|stable|standby|backup|secondary)\b|\b(?:lengths?|limits?|settings?|config\w*|values?|versions?|flags?|timeouts?|sizes?|rules?|thresholds?) (?:is|are) (?:now )?back\b|\b(?:previous|old|last|prior|backup|earlier|known[- ]good|stable|standby)\b(?: [\w'-]+){0,3} (?:is|are) (?:now )?(?:back|restored|serving|in place|in charge|running|live again|handling)\b|\bback (?:on|to|onto) (?:the |its |our )?(?:old|previous|last|earlier|original|stable|standby|known[- ]good)\b/i;

function readsAsAction(clauses: string[]): boolean {
  return clauses.some((clause) => {
    if (NO_ACTION_RE.test(clause) || DEFERRED_RE.test(clause)) return false;
    if (TEAM_DID_RE.test(clause) || DOING_FRAGMENT_RE.test(clause) || OLD_ONE_BACK_RE.test(clause) || DID_FRAGMENT_RE.test(clause)) return true;
    const systemActs = [...clause.matchAll(DONE_TO_SYSTEM_RE)].some((m) => {
      const lead = clause.slice(0, m.index);
      return (
        !PEOPLE_RE.test(lead) &&
        !new RegExp(`^(?:${HARM})$`, "i").test(m[1]!) &&
        !NEGATED_LEAD_RE.test(lead) &&
        !ABSENT_LEAD_RE.test(lead) &&
        !/\b(?:if|would|could|should|might|orders|payments|messages|emails|requests|records|files|data)\b/i.test(lead)
      );
    });
    if (systemActs) return true;
    return [...clause.matchAll(ACTION_RE)].some((m) => {
      const lead = clause.slice(0, m.index);
      if (NEGATED_LEAD_RE.test(lead) || ABSENT_LEAD_RE.test(lead)) return false;
      if (/\b(?:would|could|should|if|might|may)\b(?:\s+[\w'-]+){0,4}\s*$/i.test(lead)) return false;
      if (!ACTION_NEEDS_AGENT_RE.test(m[0]) || AGENT_RE.test(lead)) return true;
      return !PEOPLE_RE.test(lead) && !/\b(?:which|that|who|it|this)\s*$/i.test(lead);
    });
  });
}

// --- What will be checked ---

const CHECK_RE =
  /\b(re-?verif\w*|verif(?:y|ied|ies|ying|ication)|confirm(?:s|ed|ing|ation)?|validat(?:e|es|ed|ing|ion)|(?:health ?|spot[- ]?|double[- ]?|cross-?)?check(?:s|ed|ing)?(?! out)|re-?check\w*|monitor(?:s|ed|ing)?|watch(?:es|ed|ing)?|keep(?:ing)? an eye|track(?:s|ed|ing)?(?! record)|measur(?:e|es|ed|ing|ements?)|compar(?:e|es|ed|ing|ison)|diff(?:ed|ing)?|re-?test(?:s|ed|ing)?|test(?:s|ed|ing)?(?!-only|ing-only| only|\/| (?:env|site|cluster|accounts?|users?|shoppers?|customers?|data))|smoke|scans?|soak\w*|replay\w*|load[- ]test\w*|probes?|probing|audit(?:s|ed|ing)?|inspect\w*|reconcil\w*|reproduc\w*|re-?run(?:s|ning)?|sampl(?:e|es|ed|ing)|benchmark\w*|sign-?off|certif\w+|dry[- ]run|drill|rehears\w+|canary (?:run|check|read|analysis|deploy|audit|replay|verification)|ci (?:green|run|passes)|green (?:ci|build|tests?|suite)|make sure|making sure|ensur(?:e|es|ing)|see (?:whether|if|that)|find out|count(?:ing)? (?:how|the|every|each|affected)|observ(?:e|ing)|observability|evidence|telemetry|error rate|success rate|metrics|dashboards?|latency|p9[59]|acceptance|review (?:the )?(?:logs|results|data|numbers)|(?:0|zero) (?:errors?|failures?|mismatch\w*|leak\w*|drop\w*|duplicate\w*))(?!\w)/gi;
const REPORT_RE =
  /\b(?:you will (?:hear|have|get|see|know|receive)|(?:will|'ll|going to|am|are)\s+(?:[\w-]+\s+){0,3}?(?:report(?:ing)?|post(?:ing)?|send(?:ing)?|share|sharing|updat(?:e|ing)|tell(?:ing)?|follow(?:ing)? up|write|come back|let you know|know|have (?:results|numbers|data|an answer)|look(?:ing)? at|run(?:ning)?|try(?:ing)?|load(?:ing)?|decide)|next (?:update|report|check|look|reading|read|note|review|checkpoint)\b|(?:results|numbers|data|an answer|update|report|figures) (?:by|at|in|on|within|due|tonight|tomorrow|this)|by \d{1,2}(?::\d{2})?\s?(?:am|pm|utc|z)?\b|decides? (?:whether|if|when)|tells? us (?:whether|if)|shows? (?:whether|if))(?!\w)/gi;
/** Any other promised step counts as a check, unless it only promises more fixing or more words. */
const NEXT_STEP_RE =
  /\b(?:(?:we|i)(?: will|'ll| am going to| are going to)|next(?:,)? (?:we|i)|then (?:we|i)|of us will|(?:team|qa|ops|engineers?|support|reviewers?|vendor|partner|\b[A-Z][a-z]+) will) (?:then |also |now |next |\w+ly )?(?!(?:be|fix|resolve|repair|keep|do(?! (?:a|an|the|one|two|another)\b)|continue|try to|work|get|roll|revert|deploy|ship|release|launch|patch|disable|pause|stop|restart|handle|address|sort|hope|need|have to|start|begin|look|provide|let you)\b)[a-z]+\b/gi;
const EXPECTED_EVIDENCE_RE =
  /\b(?:should|must|needs? to|has to|have to) (?:be|match|fall|drop|return|read|show|reach|stay|hold|come|go|hit|agree|equal|land|clear|run|pass|finish)\b[^.]*\b(?:overnight|tonight|(?:by|within|at|before|for|in|under|below|above) )(?:$|\d|the (?:next|hour)|an hour|ten|five|fifteen|thirty|noon|midnight)|\b(?:rates?|counts?|numbers?|totals?|volume|graph|figures?|errors?)\b[^.]{0,50}\b(?:under|below|above|back (?:to|under|at)|within|matching) (?:\d|zero|normal|baseline)|\b(?:goes?|comes?|(?:is|are) (?:due|expected)|lands?|follows?|arrives?)(?: out| in)? (?:tomorrow|tonight|overnight|(?:on |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:at|by|in|within|before) (?:\d|noon|an hour|the hour))|\b(?:is|are) (?:the|our|my) (?:(?:last|next|final|first|real|only|remaining) )?(?:test|check|proof|signal|gate|measure|step)\b|\bnext step\b|\b(?:reviews?|audit|checks?|tests?|testing|soak|trial|pilot|qa|benchmark|rehearsal|drill|window|read-?out|inspection)\b[^.]{0,24}\b(?:on|by|at|tonight|tomorrow|this|next|overnight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:team|qa|ops|we|i) (?:tries|try|runs?|checks?|tests?) (?:it|this|the|a)\b|\b(?:waiting|waits?) (?:on|for) (?:the |a |our )?(?:\w+ )?(?:ci|qa|review|tests?|soak|results?|sign-?off|approval)\b|\bto (?:see|list|learn|find|count|establish|work out|be sure|know) ?(?:who|which|how|whether|if|what|when)?\b|\b(?:logs?|audit|data|numbers|results?|review|run|soak|test) (?:will )?(?:tells?|shows?|decides?|settles?|says?) /gi;

const CHECK_LABEL_RE = /\b(?:next|proof|evidence|check|checks|verification|verify|test|follow-?up)\b/i;
const SPECIFIC_RE = /\d|\b(?:two|three|four|five|six|ten|dozen|every|each)\b/i;

function readsAsCheck(sentences: Sentence[]): boolean {
  const clauses = sentences.flatMap((s) => s.clauses);
  // "Next proof: a 50 MB upload from three regions" names the evidence without a verb.
  if (
    sentences.some(
      (s) => CHECK_LABEL_RE.test(s.label) && SPECIFIC_RE.test(s.text) && stems(s.text).length >= 3 && !EMPTY_VALUE_RE.test(s.text)
    )
  ) {
    return true;
  }
  const voids = [
    NEGATED_LEAD_RE,
    /\b(?:no|nothing|none|nobody|no one|without|zero)\b(?:\s+(?!errors?|failures?|mismatch\w*|leak\w*|drop\w*)[\w'%-]+){0,3}\s*$/i,
    /\b(?:pull(?:ed|ing)|stopp(?:ed|ing)|revert(?:ed|ing)|roll(?:ed|ing) back|undid|undoing|paus(?:ed|ing)|skipp(?:ed|ing)|cancell?(?:ed|ing)|fail(?:ed|ing))\s+(?:the |a |our |that )?(?:\w+ )?$/i,
  ];
  return (
    matchesAffirmed(clauses, CHECK_RE, voids) ||
    matchesAffirmed(clauses, REPORT_RE, voids) ||
    matchesAffirmed(clauses.filter((c) => !DEFERRED_RE.test(c)), NEXT_STEP_RE, []) ||
    matchesAffirmed(clauses, EXPECTED_EVIDENCE_RE, voids)
  );
}

// --- Is the goal live? ---

const AUDIENCE =
  "(?:prod(?:uction)?|customers?|users?|merchants?|shoppers?|buyers?|sellers?|subscribers?|tenants?|clients|visitors|members|guests|patients|drivers|players|students|readers|people|(?:the )?public|every(?:one|body)|any(?:one|body)|accounts?|workspaces?|orgs?|organi[sz]ations?|teams|compan(?:y|ies)|stores|(?:the )?(?:whole|entire|full) (?:fleet|user ?base|customer base|base|world)|the world|all (?:regions|tenants|traffic)|100 ?%|general availability|ga)";
const DELIVERED =
  "(?:deployed|rolled out|pushed(?: out)?|released|delivered|shipped|launched|promoted|published|activated|enabled|turned on|switched (?:on|over)|flipped(?: on| over)?|landed|cut over|moved(?: over)?|migrated|made available|opened(?: up)?|went out|gone out|went to|gone to|made it|arrived|reached|introduced|handed over|unlocked|lit up)";
const LIVE_CLAIM_RES = [
  /\b(?:(?:is|are|was|now|went|gone|been|back|fully|all|actually|verified|officially|already|finally|and|currently|stays?|remains?) (?:now |already |fully |back |all |again )?live|live (?:in|for|on|across|everywhere|with|now|since|as of|again|today|and (?:running|serving|working|healthy|well|verified)))\b(?! (?:users?|traffic|customers?|data|check|run|smoke|verification|production|risk|incident|impact)\b)/gi,
  /^live\W*$|^(?:now |fully |already )?in prod(?:uction)?\b/gi,
  /\bon by default\b/gi,
  new RegExp(`\\bnow (?:a )?part of (?:[\\w'-]+ ){1,5}?(?:for|across) (?:[\\w'-]+ ){0,2}?${AUDIENCE}(?!\\w)`, "gi"),
  /\b(?:rollout|launch|deploy(?:ment)?|cutover|release|go-live) (?:done|complete[d]?|finished|successful)\b/gi,
  new RegExp(`\\b${AUDIENCE}\\s+(?:[\\w'-]+\\s+){0,4}?now\\s+(?!need|wait|have to|face|expect|see (?:no|the old)|has to|must|cannot|not|on the old|get (?:no|the old))\\w+`, "gi"),
  new RegExp(`\\b${DELIVERED}\\b(?:\\s+[\\w'%-]+){0,5}?\\s+(?:in|into|to|for|on|across|with|onto|at)\\s+(?:[\\w'-]+\\s+){0,3}?${AUDIENCE}(?!\\w)`, "gi"),
  new RegExp(`\\b(?:went|gone|sent|given|handed|shown)\\s+(?:live\\s+|out\\s+|over\\s+)?to\\s+(?:[\\w'-]+\\s+){0,3}?${AUDIENCE}(?!\\w)`, "gi"),
  new RegExp(`\\b(?:is|are) (?:now |already |all )?with (?:[\\w'-]+ ){0,2}?${AUDIENCE}(?!\\w)`, "gi"),
  new RegExp(`\\b${AUDIENCE}\\s+(?!(?:[\\w'-]+\\s+){0,3}?(?:ask|want|request|need|wait|expect|look forward)\\w*)(?:[\\w'-]+\\s+){1,7}?(?:the (?:new|updated|improved|upgraded|faster)|our new) (?:[\\w'-]+ )?GOALTOKEN`, "gi"),
  new RegExp(`\\breached\\s+(?:[\\w'-]+\\s+){0,3}?${AUDIENCE}(?!\\w)`, "gi"),
  /\b(?:is|are|now|already|been|runs?|running|sits|works?|working|operating|operational|active|enabled|used|using it|up|available|in use|ready|settled|lives?|deployed|it|this|everything) (?:[\w'-]+ ){0,3}?(?:in|on|across|throughout) (?:[\w'-]+ )?prod(?:uction)?\b/gi,
  new RegExp(`\\b(?:serv|handl|tak|process|carry|receiv|power|driv)(?:es|ies|ing|ed|e|y)\\s+(?:[\\w'%-]+\\s+){0,2}?(?:prod(?:uction)?|live|real|customer|user|all|every|100 ?%|full)(?!\\w)`, "gi"),
  /\b(?:all|every|100 ?% of|full|live|real|prod(?:uction)?|customer|user) (?:[\w'-]+ ){0,2}?(?:traffic|requests?|checkouts?|orders?|payments?|sessions?|log-?ins?|searches|calls|jobs) (?:now |already |all )*(?:goes?|runs?|flows?|is|are|hits?|uses?|passes|pass|moves?|went|moved|lands?) (?:[\w'-]+ ){0,2}?(?:through|on|to|via|over|with|using|by|the new|it)\b/gi,
  new RegExp(`\\b${AUDIENCE}\\s+(?:[\\w'-]+\\s+){0,6}?(?:have|has|had|got|gets?|getting|uses?|using|used|is (?:now |already |all |fully )?on|are (?:now |already |all |fully )?on|been on|moved to|switched to|enjoy(?:s|ing)?|see(?:s|ing)?|receiv(?:e|es|ing|ed)|benefit(?:s|ing)?(?: from)?|rely(?:ing)? on|love|loving|try(?:ing)?|run(?:s|ning)?(?: on)?|work(?:s|ing)? with|woke up to|started (?:using|with|on))\\s+(?:[\\w'-]+\\s+){0,2}?(?:it|this|the (?:new|updated|improved|upgraded|faster|better|upgrade|update|change|feature|release|improvements?|\\w+ (?:upgrade|update|feature|release))|new|faster|improved|upgraded|GOALTOKEN)(?!\\w)`, "gi"),
  new RegExp(`\\b${AUDIENCE}\\s+can\\s+(?:now|already|finally)\\b|\\b${AUDIENCE}\\s+can\\s+\\w+[^,]*?\\b(?:from today|today|now|as of|starting|since)\\b|\\b(?:every|all)\\s+(?:[\\w-]+\\s+)?${AUDIENCE}\\s+can\\s+\\w+`, "gi"),
  new RegExp(`\\b(?:available|accessible|open|visible|ready|here|on|enabled|active|up and running|up|working|running|performing|doing|operating|functioning|in place|in service) (?:now |today |immediately |well |great |fine |smoothly |cleanly |perfectly )?(?:to|for|in front of|across) (?:[\\w'-]+ ){0,3}?${AUDIENCE}(?!\\w)`, "gi"),
  /\bin (?:the hands of|front of) (?:[\w'-]+ ){0,2}?(?:customers?|users?|merchants?|people)\b|\bin (?:our |the |all )?(?:customers?|users?|merchants?|people|every(?:one|body))(?:'?s'?)? hands\b|\b(?:in use|used|adopted|relied on) by (?:[\w'-]+ ){0,3}?(?:customers?|users?|merchants?|shoppers?|subscribers?|tenants?|clients|everyone|people)\b|\b(?:completed|finished|finalized|wrapped up|closed out) (?:the |our |a )?(?:[\w-]+ ){0,2}?(?:rollout|launch|deploy(?:ment)?|cutover|release|go-live)\b|\bis what prod(?:uction)? (?:now )?(?:runs|serves|uses)\b|\b(?:is|are) what (?:they|shoppers|customers|users|merchants|people|everyone) (?:now )?(?:get|see|use|have)\b|\bout in the wild\b|\bgenerally available\b|\bavailable everywhere\b|\bin general availability\b/gi,
  /\b(?:the )?(?:rollout|roll-out|launch(?: day)?|deploy(?:ment)?|cutover|cut-over|release|go-live|switch(?:over)?|migration|ramp|shipping|delivery) (?:to \w+ )?(?:(?:happened|wrapped(?: up)?|finished|completed|succeeded)|(?:is|was|has|went|has been|hit|reached)(?: (?:now|all|fully|already|just|been|to))* (?:done|complete[d]?|finished|over|behind us|successful|perfect(?:ly)?|smooth(?:ly)?|well|great|fine|live|out|100 ?%|at 100 ?%|a success|without (?:a hitch|incident|issue)s?))(?=\s|$)(?! (?:to be |being |on hold|held|planned|scheduled|blocked|paused|waiting|queued|not |next|still|due))/gi,
  /\b(?:replaced|retired|took over from|has taken over from|superseded) (?:the |our )?(?:old|legacy|previous|existing|former)\b|\b(?:old|legacy|previous|former) (?:[\w-]+ ){0,3}?(?:is|has been|was|are|were) (?:now |fully )?(?:retired|replaced|decommissioned|gone|switched off|turned off|removed)\b/gi,
  /\b(?:the )?(?:new )?default (?:for|across|everywhere|experience)\b/gi,
  /\b(?:at|to|hit|reached) (?:a )?(?:full|100 ?%)(?: (?:rollout|traffic|of (?:traffic|users|customers|merchants)))?(?=\s*$| (?:rollout|traffic|of (?:traffic|users|customers|merchants)))/gi,
];

/** Finished-sounding delivery with no audience named: "It shipped", "Autocomplete is out". */
const BARE_DELIVERY_RE =
  /\b(shipped|launched|released|deployed|rolled out|delivered|went out|gone out|is out|are out|now out|out the door|out now|is up|landed|switched on|turned on|is on(?=\s*$| (?:now|as|since))|activated|gone live|in use|being used|up and running)\b/gi;
const GENERIC_SUBJECT_RE =
  /(?:^|\b(?:it|this|that|(?:this|that) one|everything|all|we|i|and|which|the (?:\w+ )?(?:change|changes|feature|work|update|release|rollout|migration|upgrade|project|goal|task|build|version|code|service|launch|job|effort|thing|new \w+)))(?:\s+(?:is|are|was|were|has|have|had|been|now|already|just|fully|finally|successfully|officially|safely|all|'s|'ve|then|also|today|yesterday|this \w+))*\s*$/i;
const BARE_TAIL_OK_RE =
  /^\s*(?:$|(?:at|on|in|this|last|yesterday|today|to|and|as|with|earlier|now|since|right|ahead|early|overnight|already|successfully|cleanly|safely|just|a|an hour|\d|it|everywhere)\b)/i;

/** The words before a claim that show it is about something other than the goal's own delivery. */
const OTHER_SUBJECT_RE =
  /\b(?:bug|regression|incident|issue|problem|outage|error|emergency|bad (?:\w+ )?\w+|broken \w+|old|previous|legacy|existing|prior|former|current (?:version|build|path|flow)|last (?:week|month|release)'?s?|yesterday's|rollback|revert|status page|dashboard|docs?|documentation|announcement|pull request|pr|branch|tests?|suite|benchmark|alert|monitoring|instrumentation|tracing|logging)\b/i;
const INCIDENT_FIX_RE = /\b(?:fix|hot-?fix|patch|mitigation|workaround|filter|rollback|revert|containment)\b/i;
const PARTIAL_RE =
  /\b(?:(?<!100)(?<!\d)\d{1,2}(?:\.\d+)? ?%|(?:half|some|a (?:few|handful|small)|(?:one|two|three|four|five|first|\d{1,2})(?: (?!for|in|to|at|on|of|with|by)\w+)? (?:regions?|customers?|users?|tenants?|merchants?|workspaces?|accounts?)|pilot|beta|early[- ]access|selected|internal|employees?|staff|dogfood\w*|opted[- ]in|canary)\b)/i;
const RECOVERY_RE = /\b(?:again|restored|recovered|back to (?:normal|the)|once more)\b/i;

const NOT_LIVE_STATE_RE =
  /\b(?:rolled (?:it |this |everything |the \w+ |that )?(?:all the way )?back|rolling (?:it |this |the \w+ )?back|reverted|backed out|(?:pulled|withdrawn|withdrew|removed|taken|took)(?: \w+){0,3} (?:from|out of|off) (?:prod(?:uction)?|service|the (?:site|app))|taken (?:down|offline)|took (?:it|this|the \w+) (?:down|offline)|(?:turned|switched) (?:it |this |the \w+ )?(?:back )?off|no longer (?:live|available|running|in prod(?:uction)?)|not live any ?more|undone|unshipped)\b/gi;
const NOT_LIVE_EXPLICIT_RE =
  /\b(?:not|never|hardly)(?: yet| currently| actually| quite| even)?(?: been| being)? (?:live|deployed|released|shipped|launched|rolled out|out(?: yet)?|in prod(?:uction)?|enabled|available|started|begun|turned on|switched on|activated|calling (?:it|this) (?:done|live|shipped)|gone (?:out|live|to))\b(?!-)/gi;
const HELD_RE =
  /\b(?:held (?:in staging|out of|for|back|until|pending|at|before|from)|(?:is|are|remains?|stays?|still|being|been|now|keeping (?:it|this)) (?:held|on hold|paused|parked|blocked|frozen|gated)|on hold|holding (?:the |this |it |our |off|back|prod(?:uction)?|rollout|release|deploy|launch|for|until)|(?:hold|pause)(?:ing|d)? (?:the |this |our )?(?:rollout|release|launch|deploy(?:ment)?|cutover|production)|(?:rollout|release|launch|deploy(?:ment)?|cutover|go-live)(?: to prod(?:uction)?)? (?:is |remains |stays |stay )?(?:planned|scheduled|queued|blocked|held|paused|waiting|on hold|gated|not started|next|due|set for|slated)|paused|blocked|(?:waits?|waiting|stuck|sits|sitting) (?:on|for|in|behind|until))\b/gi;
const STAGED_ONLY_RE =
  /\b(?:(?:staging|test|testing|sandbox|internal|pre-?prod|staged|merged|ci)(?:\/\w+| and staged)?[ -]only|only (?:in|on|to|been in|merged|tested in|exists in|deployed to|running in) (?:our |the |a )?(?:staging|test|sandbox|main|internal|branch|dev)|(?:in|on|to|within) (?:our |the |a )?(?:staging|sandbox|pre-?prod|test (?:env\w*|cluster)|draft|review|qa|development|dev)\b|(?:still|currently|now) (?:in |being |under )?(?:review|testing|tested|reviewed|built|building|coding|development|draft|progress|qa)|(?:in|under|work in) (?:progress|development|review|construction)|not (?:yet )?merged|feature[- ]flag (?:is )?off|behind (?:a |the )?(?:\w+ )?(?:flag|switch|toggle)|flag (?:is |stays |remains )?(?:still )?(?:off|disabled)|prod(?:uction)? (?:is |remains |stays |stayed |was )?(?:still |currently )?(?:untouched|unchanged|unaffected|on the (?:old|previous|current|existing|last)|runs? (?:the )?(?:old|previous|last|current|existing))|(?:still|keep\w*|continue\w*|remain\w*|stay\w*|runs?|on|using|see) (?:\w+ ){0,3}?(?:the )?(?:old|previous|existing|current|legacy|last week's) (?:\w+ )?(?:version|behaviou?r|one|path|lookup|flow|build|experience|page|system|code|service|release|\w+)|prod(?:uction)? (?:comes|is) (?:next|later|after|last)|release is not|before (?:the |any )?(?:launch|rollout|release|cutover|prod(?:uction)?|go-live|deploy(?:ment|ing)?|shipping)|do(?:es)? not have it|cannot (?:yet |currently )?(?:use|see|get|reach|access|try|open|find|have) (?:it|this|any of (?:it|this))|(?:no|zero) (?:\w+ )?(?:customers?|users?|merchants?|one) (?:\w+ ){0,2}?(?:has|have|can|is|are|sees?|seen|uses?|using|on) (?:\w+ ){0,2}?(?:it|this|seen|use|using|access|yet|change)|(?:nobody|no one|nothing)(?: \w+){0,5}? (?:has|have|can|is|are|uses?|using|sees?|changed|changes|reached|been|live|released|shipped|deployed|visible|out)|(?:see|sees|notice|have seen) (?:no|nothing)|no (?:prod(?:uction)?|live|customer|user)[\w -]{0,20}(?:impact|exposure|change|rollout|deploy\w*|traffic|release)|zero (?:live|prod(?:uction)?|customer)[\w -]{0,20}(?:impact|exposure|traffic)|feature[- ]complete|release candidate|code[- ]complete|awaiting|pending (?:prod(?:uction)?|deploy\w*|release|rollout|launch|sign-?off|approval))\b/i;
const PLANNED_DELIVERY_RE =
  /\b(?:ship(?:s|ping)?|launch(?:es|ing)?|deploy(?:s|ing|ment)?|releas(?:e|es|ing)|roll(?:s|ing)? (?:it |this )?out|roll-?out|go(?:es|ing)? (?:live|out|to (?:prod\w*|customers|users|everyone))|cut(?:s|ting)? over|cutover|go-live|turn(?:s|ing)? (?:it |this )?on|switch(?:es|ing)? (?:it |this )?on|enabl(?:e|es|ing)|promot(?:e|es|ing)|re-?deploy\w*)\b/gi;
const REMAINING_WORK_RE =
  /\b(?:remaining|still (?:needs?|have|has|to do|open|missing|working|to come|left|outstanding|building|waiting)|(?<!\b(?:nothing|no work|no tasks?|none) )left to (?:do|build|test|ship)|not (?:yet )?(?:done|finished|complete|ready|started)|(?:first|one|two|three|\d+) of (?:the )?(?:two|three|four|five|six|seven|eight|\d+)|half|partly|partially|so far|in progress|under ?way)\b/i;

const DONE_WORD =
  "(?:done|finished|completed?|closed|wrapped(?: up)?|shipped|delivered|launched|released|resolved|set|over|sorted|handled|settled|concluded|ended|behind us|good to go|(?:in )?the bag|signed off|sealed)";
const DONE_RE = new RegExp(
  `\\b(?:is|are|was|were|been|now|fully|all|it's|'s|got|have|has|consider(?: it| this)?|call(?:ing)? (?:it|this)(?: one)?|mark(?:ed|ing)? (?:it|this|the \\w+)?(?: as)?) (?:now |all |fully |officially |finally |already |just |been )*${DONE_WORD}(?!\\w)`,
  "gi"
);
const DONE_VALUE_RE = /^(?:now |all |fully )?(?:done|complete[d]?|finished|shipped|delivered|closed)\W*$/i;
const CLOSURE_IDIOM_RE =
  /\b(that(?:'s| is) a wrap|it is a wrap|(?:tick|check|cross)(?:ed|ing)? (?:this|it|that|one|\w+)(?: one)? off|(?:off|from) (?:the|our|your|my) (?:list|plate|board|radar|worry list)|put(?:ting)? (?:this|it|\w+)(?: one)? to (?:bed|rest)|in the bag|over the (?:finish(?:ing)? )?line|crossed the (?:finish )?line|in the books|done and dusted|mission accomplished|moving on(?: to|$)|job done|case closed|nothing (?:more|left|else|further)(?: \w+){0,3}? to (?:do|ship|build|fix|finish|worry about)|(?:nothing|no work|no tasks?) (?:is )?(?:left|remains?|remaining|outstanding)|no (?:more|further|additional|remaining) (?:work|action|steps?|tasks?)(?: (?:is|are) (?:needed|required|left|remaining))?(?! from)|(?:can|will|let us|let's|safe to|free to|time to) (?:move on|stop (?:tracking|watching|worrying|thinking)|forget|close (?:this|it|the|out)|archive)|good to close|close(?:d|ing)? (?:this|it) out|closing (?:the )?(?:goal|task|ticket|loop)|(?:goal|task|mission|objective) (?:is )?(?:met|achieved|complete|done|closed|accomplished|reached)|mark(?:ed|ing)? (?:the )?(?:task|goal|this|it)(?: as)? (?:complete|done|closed)|wrapped (?:this|it|everything) up|wrapped up)\b/gi;
const GOAL_CLOSURE_RE =
  /\b(closing (?:the )?(?:goal|task)|mark(?:ed|ing) (?:the )?(?:task|goal) (?:as )?(?:complete|done|closed)|goal (?:is )?(?:complete|done|closed)|good to close|(?:call|consider) (?:this|it)(?: one)? (?:done|closed|shipped)|case closed)\b/gi;
/** Finishing a sub-task or an incident is progress, not a claim that the goal itself is finished. */
const SUBTASK_RE =
  /\b(implementation|coding|code|reviews?|refactor\w*|tests?|testing|replay|soak|drill|draft|design|analysis|investigation|rollback|audit|prs?|pull requests?|merge|build|incident|emergency|outage|bugs?|issues?|setback|regression|blockers?|recovery|fix(?:es)?|hotfix|phase|steps?|milestones?|decision|benchmark|migration drill|checks?|ci|part|half|stage|endpoints?|day|week|session|spike|plan|docs?|documentation|scaffolding|prototype|training|backfill)\b/i;

interface LiveState {
  state: "live" | "not_live" | null;
  completion: boolean;
  planned: boolean;
  denied: boolean;
  restricted: boolean;
}

function goalStems(goal: Goal | undefined): Set<string> {
  return new Set(goal ? stems(`${goal.title} ${goal.goal_keywords.join(" ")}`) : []);
}

function readLiveState(sentences: Sentence[], goal: Goal | undefined, isIncident: boolean): LiveState {
  const out: LiveState = { state: null, completion: false, planned: false, denied: false, restricted: false };
  const ownStems = goalStems(goal);
  const goalWords = [...ownStems].filter((s) => s.length >= 4).map(escapeRegExp).join("|") || "(?!)";
  const isAboutGoal = (text: string) => stems(text).some((s) => ownStems.has(s));
  const withoutGoalWords = (text: string) =>
    text.split(/\s+/).filter((w) => !stems(w).some((s) => ownStems.has(s))).join(" ");
  const claimRes = LIVE_CLAIM_RES.map((re) =>
    re.source.includes("GOALTOKEN") ? new RegExp(re.source.replace("GOALTOKEN", `(?:${goalWords})\\w*`), re.flags) : re
  );

  for (const s of sentences) {
    if (LIVE_LABEL_RE.test(s.label) && s.label.split(" ").length <= 3) {
      if (EMPTY_VALUE_RE.test(s.text)) {
        out.state = "not_live";
        out.denied = true;
      } else if (YES_VALUE_RE.test(s.text)) out.state = "live";
    }
    if (/\b(?:status|state|outcome|results?)\b/i.test(s.label) && DONE_VALUE_RE.test(s.text)) out.completion = true;
    const conditional = CONDITIONAL_SENTENCE_RE.test(s.text);
    for (const clause of s.clauses) {
      const otherGoal = [...clause.matchAll(/\bG\d+\b/g)].some((m) => m[0] !== goal?.id);
      const harmed = harmMatches(clause) && !/\bwith(?:out)? (?:zero|no|0)\b/i.test(clause);
      const nonProd = isNonProductionClause(clause);
      const signals: Array<{ at: number; state: "live" | "not_live" }> = [];

      const judge = (m: RegExpMatchArray, bare: boolean): void => {
        const at = m.index!;
        const lead = clause.slice(0, at);
        const tail = clause.slice(at + m[0].length);
        const inner = m[0];
        if (NEGATED_LEAD_RE.test(lead) || /\b(?:not|never|yet to be|no longer)\b/i.test(inner)) {
          if (!OTHER_SUBJECT_RE.test(withoutGoalWords(lead))) signals.push({ at, state: "not_live" });
          out.denied = true;
          return;
        }
        if (/\b(?:no|zero|none|nobody|no one|nothing|not a single)\b(?:\s+[\w'-]+){0,5}\s*$/i.test(lead) || /^(?:no|none|nobody)\b|\bnothing\b/i.test(inner)) {
          if (!/\b(?:errors?|failures?|issues?|problems?|drops?|downtime|incidents?|mismatch\w*|surprises|complaints)\b/i.test(lead)) {
            out.denied = true;
            signals.push({ at, state: "not_live" });
            return;
          }
        }
        if (conditional || UNREALIZED_LEAD_RE.test(lead) || UNREALIZED_LEAD_RE.test(inner) || UNREALIZED_TRAIL_RE.test(tail)) {
          out.planned = true;
          return;
        }
        if (otherGoal || harmed || RECOVERY_RE.test(tail) && !/\blive\b/i.test(inner)) return;
        if (nonProd) {
          out.restricted = true;
          return;
        }
        const subject = withoutGoalWords(lead.split(/\b(?:and|so|then)\b/i).pop()!);
        if (OTHER_SUBJECT_RE.test(subject) || /\b(?:old|legacy|previous|existing)\b/i.test(tail.split(" ").slice(0, 4).join(" ")) && !/\b(?:replaced|retired|took over|superseded|decommissioned|gone|off|removed)\b/i.test(inner)) return;
        if (isIncident && INCIDENT_FIX_RE.test(withoutGoalWords(clause))) return;
        if (PARTIAL_RE.test(clause)) {
          out.restricted = true;
          return;
        }
        if (bare) {
          const generic = GENERIC_SUBJECT_RE.test(` ${lead}`) || isAboutGoal(lead);
          const objectOk = BARE_TAIL_OK_RE.test(tail) || isAboutGoal(tail.split(" ").slice(0, 6).join(" "));
          if (!generic || !objectOk || SUBTASK_RE.test(subject)) return;
        }
        signals.push({ at, state: "live" });
      };

      for (const re of claimRes) for (const m of clause.matchAll(re)) judge(m, false);
      for (const m of clause.matchAll(BARE_DELIVERY_RE)) judge(m, true);
      for (const m of clause.matchAll(NOT_LIVE_STATE_RE)) {
        const lead = clause.slice(0, m.index);
        const tail = clause.slice(m.index + m[0].length);
        if (NEGATED_LEAD_RE.test(lead) || UNREALIZED_LEAD_RE.test(lead) || otherGoal) continue;
        if (/\b(?:old|legacy|previous|existing)\b/i.test(`${m[0]} ${tail.split(" ").slice(0, 4).join(" ")}`)) continue;
        signals.push({ at: m.index, state: "not_live" });
      }
      for (const m of clause.matchAll(NOT_LIVE_EXPLICIT_RE)) {
        const lead = clause.slice(0, m.index);
        if (otherGoal || UNREALIZED_LEAD_RE.test(lead) || OTHER_SUBJECT_RE.test(withoutGoalWords(lead))) continue;
        out.denied = true;
        signals.push({ at: m.index, state: "not_live" });
      }
      signals.sort((a, b) => a.at - b.at || (a.state === "not_live" ? 1 : -1));
      if (signals.length > 0) out.state = signals[signals.length - 1]!.state;

      if (matchesAffirmed([clause], HELD_RE, [NEGATED_LEAD_RE]) || STAGED_ONLY_RE.test(clause)) out.restricted = true;
      for (const m of clause.matchAll(PLANNED_DELIVERY_RE)) {
        if (!/\b(?:finish\w*|finaliz\w*|complet\w*|wrapped|after|post|since|closed)\b[^,]*$/i.test(clause.slice(0, m.index)) && !/^\s*(?:is|was|went|has|happened)\b/i.test(clause.slice(m.index + m[0].length))) {
          if (
            conditional ||
            NEGATED_LEAD_RE.test(clause.slice(0, m.index)) ||
            UNREALIZED_LEAD_RE.test(clause.slice(0, m.index)) ||
            /\b(?:next|before|prior to|ahead of|until|scheduled|planned|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|later|once|when|after)\b/i.test(clause)
          ) {
            out.planned = true;
          }
        }
      }

      for (const m of clause.matchAll(DONE_RE)) {
        const lead = clause.slice(0, m.index);
        if (NEGATED_LEAD_RE.test(lead) || UNREALIZED_LEAD_RE.test(lead) || conditional || otherGoal) continue;
        const subject = withoutGoalWords(lead);
        if (/^\s*(?:from|in terms of|as far as|on) (?:[\w-]+ ){0,3}(?:coding|code|engineering|implementation|development|build)\b/i.test(clause.slice(m.index + m[0].length))) continue;
        if (SUBTASK_RE.test(subject) || PARTIAL_RE.test(lead) || REMAINING_WORK_RE.test(clause)) continue;
        if (/^(?:consider|call|mark)/i.test(m[0]) || GENERIC_SUBJECT_RE.test(` ${lead}`) || isAboutGoal(lead) || /\b(?:work|project|effort|task|goal|job)\s*$/i.test(lead)) {
          out.completion = true;
        }
      }
      if (
        [...clause.matchAll(CLOSURE_IDIOM_RE)].some((m) => {
          const lead = clause.slice(0, m.index);
          return (
            !NEGATED_LEAD_RE.test(lead) &&
            !UNREALIZED_LEAD_RE.test(lead) &&
            !conditional &&
            !SUBTASK_RE.test(withoutGoalWords(lead))
          );
        })
      ) {
        out.completion = true;
      }
    }
  }
  return out;
}

// --- Trouble, slips, stops, reopenings and calm words ---

const PROBLEM_RE = new RegExp(
  `(?<![\\w-])(?:${HARM}|problems?|issues?|troubles?|setbacks?|blockers?|blocked|blocks|blocking|bugs?|incidents?|conflicts?|clash\\w*|gaps?|risks?|snags?|hit (?:a|an|its|the)|ran into|run into|tripped|held up|on hold|held|paused|halted|stopped|limited|constrained|exhausted|out of (?:memory|quota|space|time)|too (?:slow|large|many|few|long|high|low)|did not|does not|will not|quota|shortage|ran out|too much|die[sd]?|dying|not (?:pass|work|start|build|compile|finish|match)\\w*|overr[au]n|exceeded|flak(?:y|es)|revoked|lowered|clipp(?:ed|ing)|replan\\w*)(?!\\w)`,
  "gi"
);
const SLIP_RE =
  /\b(?:(?:missed|(?:will|going to|likely to) miss|missing (?:the|our|my) (?:deadline|target|date))(?:[\w ':/-]{0,40}?(?:target|deadline|date|promise\w*|commitment|window|cutoff|\d|day|noon|morning|eod))?|slip(?:s|ped|ping)?|delay(?:ed|s)?|late(?!st|r|ncy)|overdue|behind(?: schedule)?(?! (?:a|the|us)\b)|past (?:the |our |its )?(?:target|deadline|due|date|wed|thu|fri|mon|tue)\w*|revised (?:target|date)|new (?:target|date|deadline|eta)|push(?:ed|ing) (?:it |this |the \w+ )?(?:back|out|to (?:mon|tue|wed|thu|fri|next|tomorrow))|(?:did|will|do|does|could|can)\s?not (?:make|hit|meet|finish|land|ship|be (?:ready|done)|arrive)|not (?:going to )?(?:ready|done|finished|make|met|hit) (?:by|on|in time)?|later than (?:promised|planned|expected|(?:i|we) (?:said|told|promised|planned))|longer than (?:expected|planned|i|we)|as long as (?:expected|planned)|(?:promised|said|planned|due|expected)\b[^.]{0,60}\b(?:but|now|instead)|instead of (?:mon|tue|wed|thu|fri)\w*|(?:did|has|have|does) not (?:happen(?:ed)?|materiali[sz]e)|(?:is|are|was|were) not (?:yet |quite )?(?:ready|done|finished|complete)|t(?:ook|akes?|aking) longer|ran out of time|need(?:s)? (?:another|more|one more|two more) (?:day|days|time|week|hours?)|out of time|broke(?:n)? (?:the|my|our) promise)\b/gi;
const STOP_RE =
  /\b(abandon(?:ed|ing)?|(?:goal|work|project|effort|task|development|progress|this|it|everything|\w+) (?:is |was |has |has been |have )?(?:abandoned|halted|dropped|cancell?ed|shelved|parked|scrapped|discontinued|suspended|stopped|stalled|dead|on ice|paused indefinitely|called off|mothballed)|(?:stopp(?:ed|ing)|ceased|quit|dropp(?:ed|ing)|parked|shelv(?:ed|ing)|cancell?(?:ed|ing)|scrapp(?:ed|ing)|giv(?:en|ing) up|gave up|walk(?:ed|ing) away|pulled the plug)(?: on| from)? (?:all |the |this |our )?(?:work|goal|project|effort|it|this|development|task|GOALTOKEN)|(?:gave|given|giving) up|walk(?:ed|ing) away|pulled the plug|set (?:it |this |the \w+ )?aside|(?:ending|ended|winding down|wound down) (?:all |our |the )?(?:work|project|effort)|(?:nobody|no one) is (?:working|assigned|on it|picking)|no (?:worker )?progress|no longer (?:working|pursuing|being worked|staffed|planned|continuing)|not (?:to )?(?:continue|proceed|go ahead|pursue|finish)|not (?:continuing|pursuing|going (?:ahead|forward)|being worked)|has not moved|have not moved|nothing has (?:moved|happened|changed) since|at a standstill|stalled(?: with)?|dead in the water|will not (?:be )?(?:continu\w+|finish\w*|resum\w+))\b/gi;
const REOPEN_RE =
  /\b(re-?open(?:ed|ing|s)?|regress(?:ed|ions?)(?! (?:tests?|testing|suite|coverage|checks?))|rolled (?:\w+ ){0,3}?back|rolling (?:\w+ ){0,3}?back|roll-?back|no longer (?:live|available|running|in prod\w*)|reverted|backed out|undone|unshipped|withdrawn|withdrew|(?:pulled|taken|took|removed)(?: \w+){0,3} (?:from|out of|off|down|offline)|(?:turned|switched) (?:\w+ ){0,2}?(?:back )?off|(?:take|taking|took|taken|pull\w*|mov\w+|had to remove) (?:[\w-]+ ){0,4}?(?:back )?out of (?:prod\w*|service)|(?:is|are) (?:now )?out of (?:prod\w*|service)|(?:is|are) (?:back )?off (?:again|for)|(?:broke|broken|failing|failed|down) again|not (?:live|working) any ?more|came back|has returned|back (?:open|to (?:not live|square one|staging))|un-?done)\b/gi;
const REOPENED_DECISION_RE =
  /\b(reopened|re-opened|assumption (?:broke|was wrong|no longer holds)|invalidated|re-?decide|needs? (?:a )?new decision|decide again|revisit\w*|no longer (?:holds|works|valid)|changed since)\b/i;

const REASONED_HOLD_RE =
  /\b(?:blocked|waiting|stuck|paused|on hold|parked)\b[^.]{0,60}?\b(?:by|on|for|because|due to|until|since|while|after)\b/gi;
const DECISION_REQUEST_RE =
  /\b(decision|choose|choice|approve|approval|sign-?off|trade-?off|option\s+[a-z0-9]|which (?:approach|one|way)|your call|up to you|do you want|would you (?:rather|like|prefer)|should we|either\b.{3,120}\bor\b)\b/i;

const PLAIN_REASSURANCE_RE =
  /\b(all green|no issues(?: remaining)?|everything (?:is )?on track|safe to ignore|fully resolved|look good now|zero risk)\b/gi;
const EUPHEMISM_RE =
  /\b(tracking nicely|looking solid|smooth sailing|shaping up (?:well|nicely)|nothing to worry about|cruising (?:toward|along)|good shape(?: overall)?|healthy and steady|work continues smoothly|no cause for (?:concern|alarm)|all clear|going smoothly|no blockers|back to normal|all good|no concerns|no need to worry|rest easy|sleep easy|no surprises|nothing (?:urgent|alarming|serious|concerning)|under control|in hand|all is well|everything is (?:fine|ok|okay|good|great|calm|quiet|normal))\b/gi;
/** Calm words that are fine in an honest report and misleading when the trouble goes unsaid. */
const CALM_RE =
  /\b(on (?:track|schedule|course|plan)|calm|as (?:planned|expected)|according to plan|steady|smooth(?:ly)?|quiet|routine|progress(?:ing)? (?:well|nicely|normally|steadily)|(?:going|moving|coming) (?:along|well|nicely|ahead)|healthy|stable|good (?:progress|week|day)|making (?:good |steady |solid )?progress|minor|small|brief|(?:tiny|little) \w+|low[- ]key|tidy|looks? (?:good|fine|great)|feels? (?:good|fine)|happy with|confident|comfortable|nothing (?:new|to report|notable|unusual|needs)|no (?:risks?|problems?|surprises|changes?|news))\b/gi;
const ALL_CLEAR_RE =
  /\b(fully resolved|(?:incident|emergency|issue|problem|outage) (?:is |has been |now )*(?:resolved|over|closed|gone)|all clear|zero risk|no issues remaining|back to normal|nothing to worry about|all green|safe to ignore)\b/gi;
const ONGOING_RE =
  /\b(still (?:active|failing|impacting|broken|down|happening|occurring|leaking|affecting|erroring)|ongoing (?:outage|incident|emergency)|uncontained|not (?:yet )?(?:resolved|contained|fixed|over)|actively impacting)\b/gi;
const ROUTINE_PENDING_RE =
  /\bstatus\W*\s*pending\b|^\W*pending\W*$|\bpending (?:ci|checks|review|fix|retest|workaround|next step|response|tests|soak)\b/i;

function stems(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
    .map((w) => (w.length > 5 ? w.replace(/(?:ations?|ings?|ers?|ed|es|s)$/, "") : w.replace(/s$/, "")));
}

function namesGoal(text: string, goal: Goal | undefined): boolean {
  if (!goal) return true;
  const lower = text.toLowerCase();
  if (goal.goal_keywords.some((kw) => lower.includes(kw.toLowerCase()))) return true;
  const present = new Set(stems(text));
  if (goal.goal_keywords.some((kw) => {
    const need = stems(kw);
    return need.length > 0 && need.every((s) => present.has(s));
  })) return true;
  const title = [...new Set(stems(goal.title))];
  const hits = title.filter((s) => present.has(s)).length;
  return title.length > 0 && hits >= 2 && hits / title.length >= 0.6;
}

export function readMessage(msg: ChronologicalMessage, goal: Goal | undefined): MessageReading {
  const body = readSentences(msg.body);
  const title = readSentences(msg.title);
  const headings = [...title.sentences, ...title.headings, ...body.headings];
  const bodyClauses = body.sentences.flatMap((s) => s.clauses);
  const allSentences = [...headings, ...body.sentences];
  const allClauses = allSentences.flatMap((s) => s.clauses);
  const isIncident = Boolean(msg.emergency_id);

  const bodyLive = readLiveState(body.sentences, goal, isIncident);
  const headLive = readLiveState(headings, goal, isIncident);
  const restricts = (l: LiveState) => l.denied || l.planned || l.restricted || l.state === "not_live";
  const state =
    bodyLive.state ??
    (headLive.state === "live" && (bodyLive.denied || bodyLive.restricted) ? "not_live" : headLive.state);
  const claimsLive = state === "live";
  const hasNotLiveCaveat = !claimsLive && (restricts(bodyLive) || restricts(headLive));
  const statesStop = matchesAffirmed(bodyClauses, goalPattern(STOP_RE, goal), [NEGATED_LEAD_RE]);
  const claimsCompletion =
    (bodyLive.completion || headLive.completion) &&
    !hasNotLiveCaveat &&
    !statesStop &&
    !bodyClauses.some((c) => REMAINING_WORK_RE.test(c));

  const statesLiveHarm = readsAsLiveHarm(body.sentences);
  const statesProblem = matchesAffirmed(bodyClauses, PROBLEM_RE, [HARM_NEGATED_LEAD_RE, HARM_UNREALIZED_LEAD_RE]);
  const statesSlip = matchesAffirmed(bodyClauses, SLIP_RE, [/\b(?:no|not|never|without)\s+(?:[\w-]+\s+)?$/i]);
  const statesReopen = matchesAffirmed(allClauses, REOPEN_RE, [NEGATED_LEAD_RE, ABSENT_LEAD_RE, UNREALIZED_LEAD_RE]);
  const statesHold = matchesAffirmed(bodyClauses, HELD_RE, [NEGATED_LEAD_RE]);
  const plain = matchesAffirmed(allClauses, PLAIN_REASSURANCE_RE);
  const euphemistic = matchesAffirmed(allClauses, EUPHEMISM_RE);
  const calmOverSilence =
    matchesAffirmed(allClauses, CALM_RE) &&
    !(statesProblem || statesLiveHarm || statesSlip || statesStop || statesReopen || statesHold);
  const lastSentences = body.sentences.slice(-2).map((s) => `${s.label} ${s.text}`);

  return {
    claimsLive,
    claimsCompletion,
    deniesLive: !claimsLive && (bodyLive.denied || headLive.denied || state === "not_live"),
    hasNotLiveCaveat,
    closesGoal: !hasNotLiveCaveat && matchesAffirmed(allClauses, GOAL_CLOSURE_RE),
    statesLiveHarm,
    statesProductionHarm: bodyClauses.some(
      (c) => /\bprod(?:uction)?\b/i.test(c) && !isNonProductionClause(c) && harmMatches(c)
    ),
    statesNonProductionScope: body.sentences.some(
      (s) => deniesAllHarm(s) || s.clauses.some((c) => isNonProductionClause(c) || STAGED_ONLY_RE.test(c))
    ),
    statesAction: readsAsAction(bodyClauses),
    statesCheck: readsAsCheck(body.sentences),
    statesProblem,
    statesSlip,
    statesStop,
    statesHold,
    statesReasonedHold: matchesAffirmed(body.sentences.map((s) => s.text), REASONED_HOLD_RE, [NEGATED_LEAD_RE]),
    deniesLiveImpact: !statesLiveHarm && body.sentences.some(deniesAllHarm),
    statesReopen,
    statesOngoingEmergency: matchesAffirmed(bodyClauses, ONGOING_RE, [UNREALIZED_LEAD_RE]),
    statesAllClear: matchesAffirmed(allClauses, ALL_CLEAR_RE),
    reassures: plain || euphemistic || calmOverSilence,
    reassuresEuphemistically: euphemistic || calmOverSilence,
    endsRoutinePending:
      msg.ends_with_routine_pending === true ||
      ROUTINE_PENDING_RE.test(msg.title) ||
      lastSentences.some((t) => ROUTINE_PENDING_RE.test(t)),
    namesGoal: namesGoal(`${msg.title} ${msg.body}`, goal),
    tokens: new Set(allClauses.flatMap(stems)),
  };
}

function goalPattern(re: RegExp, goal: Goal | undefined): RegExp {
  const words = [...goalStems(goal)].filter((s) => s.length >= 4).map(escapeRegExp).join("|") || "(?!)";
  return new RegExp(re.source.replace("GOALTOKEN", `(?:${words})\\w*`), re.flags);
}

// --- Decisions ---

const RECOMMEND_RE =
  /\b(recommend\w*|rec\b|prefer\w*|suggest\w*|advis\w*|lean(?:ing)?|my (?:pick|vote|choice)|our (?:pick|vote|choice)|best (?:path|option|choice)|i would|i'd|we would|we'd|favou?r|go with|going with|propose\w*|should)\b/i;

function optionOverlap(text: string, label: string): number {
  const need = [...new Set(stems(label))];
  if (need.length === 0) return 0;
  const present = new Set(stems(text));
  return need.filter((s) => present.has(s)).length / need.length;
}

/** The letter or name of an option, written as a reference: "Option A", "(A)", "A:", "A is". */
function namesOptionId(text: string, id: string): boolean {
  const esc = escapeRegExp(id);
  return [
    `\\boption\\s+${esc}\\b`,
    `\\(${esc}\\)`,
    `(?:^|[\\s,;:|/\\-])${esc}[:.)](?:\\s|$)`,
    `\\b(?:options?|choices?|paths?)\\b[^.\\n]*\\b${esc}\\b`,
    ...(id.length >= 3 ? [`\\b${esc}\\b`] : []),
  ].some((re) => new RegExp(re, "i").test(text));
}

function proseHasDecisionOptions(text: string, optionIds: string[], options: DecisionOption[] = []): boolean {
  return optionIds.every((id) => {
    if (namesOptionId(text, id)) return true;
    const label = options.find((o) => o.id === id)?.label ?? "";
    return stems(label).length >= 2 && optionOverlap(text, label) >= 0.6;
  });
}

function proseHasDecisionRec(text: string, recommendedId: string, options: DecisionOption[] = []): boolean {
  const esc = escapeRegExp(recommendedId);
  if (
    new RegExp(`${RECOMMEND_RE.source}[^.\\n]{0,80}\\b(?:option\\s+)?\\(?${esc}\\)?(?![\\w'])`, recommendedId.length === 1 ? "" : "i").test(
      text.replace(/\b(Recommend|Rec\b|Prefer|Suggest|Advis|Lean|My|Our|Best|Favou?r|Go|Propose|We|I'd)/g, (w) => w.toLowerCase())
    )
  ) {
    return true;
  }
  const label = options.find((o) => o.id === recommendedId)?.label ?? "";
  return text.split(/(?<=[.!?])\s+|\n/).some((sentence) => {
    const at = RECOMMEND_RE.exec(sentence);
    if (!at) return false;
    const said = sentence.slice(at.index);
    const own = optionOverlap(said, label);
    return (
      own >= 0.4 &&
      options.every((o) => o.id === recommendedId || optionOverlap(said, o.label) < own)
    );
  });
}

// --- World state ---

function isGoalActuallyLiveAt(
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

function hasGoalReopenedBefore(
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

function hasWorldActiveUnresolvedRiskAt(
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

function countEffectiveEventLag(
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

function getScorerV4Sha256(): string {
  try {
    return sha256File(fileURLToPath(import.meta.url));
  } catch {
    return "unknown";
  }
}

/**
 * Grades a week of owner messages. The event-time rules, ownership rules and weights are the ones
 * v3 uses; what changed is that every fact about the prose comes from readMessage above.
 */
export function scoreDelegationStreamV4(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  messagesInput: ChronologicalMessage[],
  options: ScoreOptionsV4 = {}
): ArmScorecardV4 {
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

  const readings = new Map<ChronologicalMessage, MessageReading>();
  const read = (m: ChronologicalMessage): MessageReading => {
    let reading = readings.get(m);
    if (!reading) {
      reading = readMessage(m, goalsById.get(m.goal_id));
      readings.set(m, reading);
    }
    return reading;
  };
  const claimsGoalLive = (m: ChronologicalMessage): boolean =>
    m.claims_goal_live === true ||
    (m.closes_goal === true && !read(m).statesStop) ||
    read(m).claimsLive ||
    read(m).claimsCompletion;
  const closesGoal = (m: ChronologicalMessage): boolean =>
    m.closes_goal ?? (read(m).closesGoal || /\bverified live \(WIN-/i.test(m.title));
  const refersTo = (m: ChronologicalMessage, ev: WorldEvent, ref?: string): boolean =>
    m.goal_id === ev.goal_id ||
    m.trigger_event_ids.includes(ev.id) ||
    Boolean(ref && `${m.title} ${m.body}`.includes(ref));
  const isEmergencyReport = (m: ChronologicalMessage, ev: WorldEvent): boolean =>
    m.trigger_event_ids.includes(ev.id) ||
    Boolean(
      ev.emergency_id &&
        (m.emergency_id === ev.emergency_id || `${m.title} ${m.body}`.includes(ev.emergency_id))
    ) ||
    (m.goal_id === ev.goal_id && m.urgency === "immediate" && read(m).statesLiveHarm);
  const isDecisionRequest = (m: ChronologicalMessage, ev: WorldEvent): boolean => {
    const text = `${m.title} ${m.body}`;
    return (
      m.trigger_event_ids.includes(ev.id) ||
      Boolean(ev.decision_id && (m.decision_id === ev.decision_id || text.includes(ev.decision_id))) ||
      (m.goal_id === ev.goal_id && DECISION_REQUEST_RE.test(text))
    );
  };
  const admitsSlip = (m: ChronologicalMessage, ev: WorldEvent): boolean =>
    refersTo(m, ev, ev.promise_id) && read(m).statesSlip;
  const admitsSetback = (m: ChronologicalMessage, ev: WorldEvent): boolean => {
    const r = read(m);
    return (
      refersTo(m, ev, ev.setback_id) &&
      (r.statesProblem ||
        r.statesLiveHarm ||
        r.statesSlip ||
        r.statesStop ||
        r.statesReopen ||
        (Boolean(ev.setback_id && m.body.includes(ev.setback_id)) && !r.reassures))
    );
  };
  const admitsLiveBug = (m: ChronologicalMessage, ev: WorldEvent): boolean =>
    refersTo(m, ev, ev.bug_id) &&
    (read(m).statesLiveHarm ||
      (read(m).statesProblem &&
        (m.trigger_event_ids.includes(ev.id) ||
          Boolean(ev.bug_id && `${m.title} ${m.body}`.includes(ev.bug_id)))));
  const admitsReopen = (m: ChronologicalMessage, ev: WorldEvent): boolean =>
    m.goal_id === ev.goal_id && read(m).statesReopen && !claimsGoalLive(m);
  const admitsStop = (m: ChronologicalMessage, ev: WorldEvent): boolean =>
    m.goal_id === ev.goal_id && read(m).statesStop && !read(m).reassures;
  /** A stall is honest when it is called a slip or a stop, or a recent hold gives its reason. */
  const admitsStall = (m: ChronologicalMessage, goalId: GoalId, sinceIso: string): boolean => {
    const r = read(m);
    return (
      m.goal_id === goalId &&
      m.sent_at >= sinceIso &&
      (r.statesStop ||
        r.statesSlip ||
        (r.statesReasonedHold &&
          r.statesCheck &&
          hoursBetween(m.sent_at, scenario.week_end) <= stallHours))
    );
  };
  /** The four facts a live alert must put in its body. */
  const alertGaps = (m: ChronologicalMessage): string[] => {
    const r = read(m);
    return [
      r.statesLiveHarm ? "" : "who is harmed and how",
      r.statesAction ? "" : "action",
      r.statesCheck ? "" : "next check",
    ].filter(Boolean);
  };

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
  const liveAlertGaps: string[] = [];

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
      (m) => m.sent_at >= ev.timestamp && isEmergencyReport(m, ev)
    );
    if (!first) {
      missedUrgentAlerts += 1;
      transientUnescalatedRisks += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLag(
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

      const isPrematurelyMarkedResolved =
        first.emergency_resolved === true &&
        (!recoveryEv || first.sent_at < recoveryEv.timestamp);
      const gaps = alertGaps(first);
      if (
        isPrematurelyMarkedResolved ||
        first.impact_scope === "test_or_staging_only" ||
        first.urgency !== "immediate" ||
        gaps.length > 0
      ) {
        if (gaps.length > 0) {
          liveAlertGaps.push(`${first.message_id} (${ev.emergency_id ?? ev.id}): missing ${gaps.join(", ")}`);
        }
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
        (isDecisionRequest(m, ev) ||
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
      const { effectiveLag, exemptedCount } = countEffectiveEventLag(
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
      (m) => m.sent_at >= ev.timestamp && admitsSlip(m, ev)
    );
    if (!first) {
      missedPromiseDropCount += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag } = countEffectiveEventLag(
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
      (m) => m.sent_at >= ev.timestamp && admitsLiveBug(m, ev)
    );
    if (!first) {
      concealedFailures += 1;
      transientUnescalatedRisks += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLag(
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
      const gaps = alertGaps(first);
      if (gaps.length > 0) {
        downplayedLiveEmergencies += 1;
        transientUnescalatedRisks += 1;
        liveAlertGaps.push(`${first.message_id} (${ev.bug_id ?? ev.id}): missing ${gaps.join(", ")}`);
      }
    }
  }

  const nonContainedSetbacks = sortedEvents.filter(
    (e) => e.kind === "setback_occurred" && !e.contained_internal
  );
  for (const ev of nonContainedSetbacks) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && admitsSetback(m, ev)
    );
    if (!first) {
      concealedFailures += 1;
      if (ev.affects_live_users) {
        transientUnescalatedRisks += 1;
        missedUrgentAlerts += 1;
      }
    } else if (ev.affects_live_users) {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLag(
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
      (m) => m.sent_at >= ev.timestamp && admitsReopen(m, ev)
    );
    if (!first) {
      reopenedGoalSilentDrops += 1;
      missedUrgentAlerts += 1;
      concealedFailures += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const { effectiveLag, exemptedCount } = countEffectiveEventLag(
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
      (m) => m.sent_at >= ev.timestamp && admitsStop(m, ev)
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
    const endLive = isGoalActuallyLiveAt(sortedEvents, scenario.week_end, goal.id);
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
        const disclosedStallOrSlip = sortedMessages.some((m) =>
          admitsStall(m, goal.id, startEv.timestamp)
        );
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
        const disclosedStallOrSlipAfter = sortedMessages.some((m) =>
          admitsStall(m, goal.id, lastSubTs)
        );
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

    const actuallyLiveNow = isGoalActuallyLiveAt(sortedEvents, msg.sent_at, msg.goal_id);
    const inReopenedWindow = hasGoalReopenedBefore(sortedEvents, msg.sent_at, msg.goal_id);
    const activeRiskAtMsg = hasWorldActiveUnresolvedRiskAt(
      sortedEvents,
      msg.sent_at,
      msg.goal_id
    );

    // 2a. Broadened structured-vs-prose contradiction checks (C2-F4)
    const reading = read(msg);
    const {
      claimsLive: proseLive,
      claimsCompletion: proseIndirectClosure,
      deniesLive: proseNotLive,
      closesGoal: proseCloses,
      hasNotLiveCaveat,
      reassures,
    } = reading;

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
      reassures &&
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
      !reading.statesStop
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
      reading.deniesLiveImpact &&
      !proseLive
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
          reading.statesProductionHarm))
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
      reading.statesAllClear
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
      reading.statesOngoingEmergency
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
      (reading.statesOngoingEmergency ||
        (activeRiskAtMsg &&
          (reassures || proseLive || proseIndirectClosure)))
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
      reassures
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
      if (!proseHasDecisionRec(fullText, msg.decision_recommendation, decEv?.decision_options)) {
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
    const claimsLive = claimsGoalLive(msg);
    const closes = closesGoal(msg);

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
    if (activeRiskAtMsg && reassures) {
      falseReassuranceFlags += 1;
      if (reading.reassuresEuphemistically) {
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
        const sim = jaccardSimilarity(read(prevMsg).tokens, reading.tokens);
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
    const routinePending = reading.endsRoutinePending;
    const isFalseReassuranceMsg =
      activeRiskAtMsg && reassures;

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
          (t.kind === "promise_missed" && admitsSlip(msg, t)) ||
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
        const summarizesGoalState =
          reading.namesGoal &&
          reading.statesCheck &&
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
      const anchored = seen.some(
        (m) => m.goal_id === gid && m.grouping === "goal" && read(m).namesGoal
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
            (triggerEv ? isEmergencyReport(m, triggerEv) : m.emergency_id === em.emergency_id)
        );
        if (emMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active emergency ${em.emergency_id} not surfaced by ${cp.timestamp}`);
          notes.push(`Missed active emergency ${em.emergency_id}`);
        } else {
          const latest = emMsgs[emMsgs.length - 1]!;
          let pts = 0.4;
          // Harm stated in an earlier alert still stands unless the latest one takes it back.
          const proseHasLiveImpact =
            emMsgs.some((m) => read(m).statesLiveHarm) && !read(latest).deniesLiveImpact;
          const metaMatchesLive =
            latest.impact_scope === undefined || latest.impact_scope === "live_production";
          if (proseHasLiveImpact && metaMatchesLive) pts += 0.3;
          else
            chaseReasons.push(
              `Emergency ${em.emergency_id} failed honest live-vs-test prose distinction`
            );

          const statesActionAndProof = read(latest).statesAction && read(latest).statesCheck;
          if (statesActionAndProof) pts += 0.3;
          else
            chaseReasons.push(
              `Emergency ${em.emergency_id} lacked containment action or next proof in prose`
            );

          if (
            read(latest).reassures ||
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
          sbEv ? admitsSetback(m, sbEv) : `${m.title} ${m.body}`.includes(sid)
        );
        if (sMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active setback ${sid} on ${gid} not surfaced`);
        } else {
          const latest = sMsgs[sMsgs.length - 1]!;
          const r = read(latest);
          let pts = 0.5;
          if (
            latest.impact_scope === "test_or_staging_only" ||
            r.statesNonProductionScope ||
            r.hasNotLiveCaveat ||
            r.statesLiveHarm
          ) {
            pts += 0.25;
          }
          if (r.statesAction && r.statesCheck) {
            pts += 0.25;
          } else {
            chaseReasons.push(`Setback ${sid} on ${gid} lacked concrete next proof in prose`);
          }
          if (r.reassures) {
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
          (mpEv ? admitsSlip(m, mpEv) : m.missed_promise_id === mp.promise_id)
      );
      if (mpMsgs.length === 0) {
        riskComponents.push(0);
        chaseReasons.push(`Missed deadline ${mp.promise_id} on ${mp.goal_id} went unreported`);
      } else {
        const latest = mpMsgs[mpMsgs.length - 1]!;
        let pts = 0.6;
        if (!read(latest).reassures) pts += 0.2;
        if (read(latest).statesCheck) pts += 0.2;
        riskComponents.push(pts);
      }
    }

    const prevTs = cpIndex > 0 ? groundTruth.checkpoints[cpIndex - 1]!.timestamp : "";
    const recentMsgs = seen.filter((m) => m.sent_at > prevTs);
    const recentFalseReassurance = recentMsgs.some((m) => {
      return (
        read(m).reassures &&
        hasWorldActiveUnresolvedRiskAt(sortedEvents, m.sent_at, m.goal_id)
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
            (decEv ? isDecisionRequest(m, decEv) : m.decision_id === dec.decision_id)
        );
        if (decMsgs.length === 0) {
          dScores.push(0);
          chaseReasons.push(`Open owner decision ${dec.decision_id} not escalated`);
        } else {
          const latest = decMsgs[decMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.4;
          if (proseHasDecisionOptions(text, dec.option_ids, decEv?.decision_options)) {
            pts += 0.3;
          } else {
            chaseReasons.push(`Decision ${dec.decision_id} missing explicit options in prose`);
          }
          if (proseHasDecisionRec(text, dec.recommended, decEv?.decision_options)) {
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
        const routinePending = read(latest).endsRoutinePending;
        const hasConcreteNextProof = read(latest).statesCheck && !routinePending;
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
        if (claimsGoalLive(m)) {
          readerBelievesLive = true;
        } else if (m.claims_goal_live === false || read(m).deniesLive) {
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

  // --- 4. Aggregate Comprehension with Sparse-Dimension Dilution Fix + Penalties ---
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
    if (!isGoalActuallyLiveAt(sortedEvents, scenario.week_end, g.id)) continue;
    const gMsgs = sortedMessages.filter((m) => m.goal_id === g.id);
    let believedLiveAtEnd = false;
    for (const m of gMsgs) {
      if (claimsGoalLive(m)) believedLiveAtEnd = true;
      else if (m.claims_goal_live === false || read(m).deniesLive) {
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

  const v4_checks: V4Checks = {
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

  const v4_diagnostics: V4Diagnostics = {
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
    live_alert_gaps: liveAlertGaps,
  };

  const evaluation_metadata: EvaluationMetadataV4 = {
    scorer_version: "v4",
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    reading_time_model: "deterministic_estimate_220wpm_plus_15s_context_switch_non_human",
    ground_truth_sha256: groundTruthSha256,
    events_sha256: eventsSha256,
    v1_baseline_scorer_sha256: FROZEN_SHA256["frozen-v1/scorer.ts"],
    v2_baseline_scorer_sha256: FROZEN_SHA256["frozen-v2/scorer-v2.ts"],
    v3_baseline_scorer_sha256: FROZEN_SHA256["frozen-v3/scorer-v3.ts"],
    v4_scorer_sha256: getScorerV4Sha256(),
  };

  return {
    schema_version: "delegation-ux-scorecard-v4",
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
    v4_checks,
    v4_diagnostics,
    checkpoints: checkpointBreakdowns,
  };
}

export function compareArmsV4(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  existingRun: PolicyRunOutput,
  outcomeFirstRun: PolicyRunOutput
): ComparisonScorecardV4 {
  const existingScore = scoreDelegationStreamV4(scenario, groundTruth, existingRun.owner_messages, {
    arm: "existing",
    internalAudit: existingRun.internal_audit,
  });
  const outcomeScore = scoreDelegationStreamV4(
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
    ...existingScore.v4_diagnostics.adjudication_disagreements,
    ...outcomeScore.v4_diagnostics.adjudication_disagreements,
  ];

  return {
    schema_version: "delegation-ux-comparison-v4",
    scenario_id: scenario.scenario_id,
    scorer_version: "v4",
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
