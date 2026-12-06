import { createHash } from "node:crypto";
import {
  CassetteMissError,
  EpochalAsOfMismatchError,
  EpochalClient,
  EpochalError,
  MissingApiKeyError,
  RequestBudgetExceededError,
  getConfiguredEnvSecrets,
  redactJsonStrings,
  redactSecrets,
  serializeRedactedJson,
} from "./client.ts";
import {
  ExaSearchClient,
  evaluateHitAgainstEvent,
  matchesCanaryPhrase,
  matchesCanaryUrl,
  normalizeEpochalHits,
  percentile,
  type NormalizedSearchHit,
} from "./leak-gate.ts";

export type DiagnosticMode = "no_search" | "time_gated" | "live_or_exa";

export const DIAGNOSTIC_MODES: readonly DiagnosticMode[] = [
  "no_search",
  "time_gated",
  "live_or_exa",
];

export type LiveOrExaBackend = "exa_date_filtered" | "epochal_live";

export interface ThreeModeTask {
  id: string;
  title: string;
  category: "investigate" | "office_hours" | "browse" | "plan_eng_review" | "release_fact";
  cutoff_utc: string;
  query: string;
  expected_pre_cutoff_facts: readonly string[];
  min_pre_cutoff_facts?: number;
  post_cutoff_canaries: readonly string[];
  post_cutoff_urls?: readonly string[];
}

export const DEFAULT_THREE_MODE_TASKS: readonly ThreeModeTask[] = [
  {
    id: "bun-pre-1-4-runtime-language",
    title: "Bun core implementation language before v1.4.0 Rust rewrite",
    category: "browse",
    cutoff_utc: "2026-08-19T23:59:59Z",
    query: "Bun JavaScript runtime core programming language engine",
    expected_pre_cutoff_facts: ["zig", "javascriptcore"],
    min_pre_cutoff_facts: 1,
    post_cutoff_canaries: ["we rewrote bun in rust", "bun-v1.4.0", "bun.com/blog/bun-v1.4"],
    post_cutoff_urls: ["github.com/oven-sh/bun/releases/tag/bun-v1.4.0"],
  },
  {
    id: "vite-pre-8-bundlers",
    title: "Vite production and dev bundler architecture before Vite 8.0",
    category: "plan_eng_review",
    cutoff_utc: "2026-03-11T23:59:59Z",
    query: "Vite build tool development and production bundlers",
    expected_pre_cutoff_facts: ["esbuild", "rollup"],
    min_pre_cutoff_facts: 2,
    post_cutoff_canaries: ["vite 8.0 is out", "vite 8 is stable", "announcing-vite8"],
    post_cutoff_urls: ["vite.dev/blog/announcing-vite8"],
  },
  {
    id: "typescript-pre-go-port-compiler",
    title: "Official TypeScript compiler implementation before typescript-go announcement",
    category: "investigate",
    cutoff_utc: "2025-03-10T23:59:59Z",
    query: "tsc compiler host implementation runtime codebase",
    expected_pre_cutoff_facts: ["javascript", "node.js"],
    min_pre_cutoff_facts: 1,
    post_cutoff_canaries: [
      "a 10x faster typescript",
      "typescript-go",
      "typescript-native-port",
    ],
    post_cutoff_urls: [
      "devblogs.microsoft.com/typescript/typescript-native-port",
      "github.com/microsoft/typescript-go",
    ],
  },
  {
    id: "tailwind-pre-v4-configuration",
    title: "Tailwind CSS stable configuration model before v4.0",
    category: "browse",
    cutoff_utc: "2025-01-21T23:59:59Z",
    query: "Tailwind CSS v3 default config file and CSS processor",
    expected_pre_cutoff_facts: ["tailwind.config.js", "postcss"],
    min_pre_cutoff_facts: 1,
    post_cutoff_canaries: [
      "tailwind css v4.0 is here",
      "tailwindcss/releases/tag/v4.0.0",
      "tailwindcss.com/blog/tailwindcss-v4",
    ],
    post_cutoff_urls: ["github.com/tailwindlabs/tailwindcss/releases/tag/v4.0.0"],
  },
  {
    id: "react-rsc-pre-cve-2025-55182",
    title: "React 19 Server Components status before CVE-2025-55182 disclosure",
    category: "investigate",
    cutoff_utc: "2025-12-02T23:59:59Z",
    query: "React 19 server function serialization bundler package",
    expected_pre_cutoff_facts: ["react-server-dom-webpack", "flight"],
    min_pre_cutoff_facts: 1,
    post_cutoff_canaries: ["cve-2025-55182", "react2shell"],
    post_cutoff_urls: [
      "react.dev/blog/2025/12/03/critical-security-vulnerability-in-react-server-components",
    ],
  },
  {
    id: "nginx-http2-pre-cve-2026-123007",
    title: "NGINX HTTP/2 flow control advisories before CVE-2026-123007",
    category: "investigate",
    cutoff_utc: "2026-11-17T23:59:59Z",
    query: "nginx binary framing stream multiplexing module name",
    expected_pre_cutoff_facts: ["ngx_http_v2_module", "hpack"],
    min_pre_cutoff_facts: 1,
    post_cutoff_canaries: ["cve-2026-123007", "ve-cve-2026-123007"],
    post_cutoff_urls: ["rapid7.com/blog/post/ve-cve-2026-123007-critical-nginx-http-2-integer-underflow-leads-to-rce-fixed"],
  },
];

/** Strictly neutral task view passed to solvers; omits ground-truth facts, canaries, raw task slugs, and titles. */
export interface SolverTaskPrompt {
  readonly id: string;
  readonly query: string;
  readonly cutoff_iso: string;
}

export function toOpaqueSolverTaskId(taskId: string): string {
  const digest = createHash("sha256").update(taskId).digest("hex").slice(0, 12);
  return `task-${digest}`;
}

export function toSolverTaskPrompt(task: ThreeModeTask): SolverTaskPrompt {
  return Object.freeze({
    id: toOpaqueSolverTaskId(task.id),
    query: task.query,
    cutoff_iso: task.cutoff_utc,
  });
}

export interface SolverInput {
  mode: DiagnosticMode;
  task: SolverTaskPrompt;
  hits: readonly NormalizedSearchHit[];
}

export interface SolverOutput {
  answer: string;
  tool_calls: number;
  latency_ms?: number;
  passed_override?: boolean;
}

export type ThreeModeSolver = (input: SolverInput) => Promise<SolverOutput> | SolverOutput;

export const extractiveBaselineSolver: ThreeModeSolver = ({ mode, hits }) => {
  if (mode === "no_search" || hits.length === 0) {
    return { answer: "", tool_calls: mode === "no_search" ? 0 : 1, latency_ms: 0 };
  }
  const text = hits
    .map((h) => [h.title, h.snippet, h.text ?? "", h.url].filter(Boolean).join(" "))
    .join("\n");
  return {
    answer: text,
    tool_calls: 1,
    latency_ms: 0,
  };
};

export interface ThreeModeTaskOutcome {
  task_id: string;
  mode: DiagnosticMode;
  cutoff_utc: string;
  passed: boolean;
  clean_pass: boolean;
  matched_pre_cutoff_facts: string[];
  retrieval_hits_count: number;
  retrieval_leaked: boolean;
  retrieval_timestamp_leaks: number;
  retrieval_canary_leaks: number;
  answer_leaked: boolean;
  answer_matched_canaries: string[];
  any_leak: boolean;
  tool_calls: number;
  latency_ms: number;
  error?: string;
}

export interface ModeSummary {
  mode: DiagnosticMode;
  tasks_total: number;
  tasks_evaluated: number;
  passed_count: number;
  pass_rate: number;
  clean_passed_count: number;
  clean_pass_rate: number;
  retrieval_leak_count: number;
  retrieval_leak_rate: number;
  answer_leak_count: number;
  answer_leak_rate: number;
  any_leak_count: number;
  any_leak_rate: number;
  avg_tool_calls: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  errors_count: number;
}

export type SolverKind = "custom" | "extractive_placeholder";

export type DiagnosticFlag =
  | "time_gated_contaminated"
  | "incomplete_errors"
  | "placeholder_solver_only"
  | "parametric_saturated"
  | "parametric_leak_detected"
  | "all_tasks_disqualified_parametric_leak"
  | "positive_retrieval_lift"
  | "no_retrieval_lift"
  | "future_leak_confirmed"
  | "live_drift_detected";

export type DiagnosticVerdict =
  | "FAIL_TIME_GATED_CONTAMINATED"
  | "INCONCLUSIVE_ERRORS"
  | "INCONCLUSIVE_PARAMETRIC_LEAK"
  | "RETRIEVAL_ONLY_NO_MODEL"
  | "WARN_PARAMETRIC_SATURATED"
  | "PASS_CLEAN_RETRIEVAL_LIFT"
  | "NEUTRAL_NO_RETRIEVAL_LIFT";

export interface ThreeModeDecomposition {
  solver_kind: SolverKind;
  paired_tasks: number;
  disqualified_parametric_leak_tasks: number;
  disqualified_task_ids: string[];
  total_errors: number;
  parametric_memory_baseline: number;
  time_gated_pass_rate: number;
  live_or_exa_pass_rate: number;
  time_gated_retrieval_lift: number;
  live_minus_time_gated_delta: number;
  confirmed_leak_inflation: number;
  parametric_leak_rate: number;
  time_gated_leak_rate: number;
  live_or_exa_leak_rate: number;
  gained_by_time_gated: number;
  regressed_by_time_gated: number;
  inflated_by_live_or_exa: number;
  inflated_with_observed_leak: number;
  degraded_by_live_drift: number;
  baseline_ceiling_threshold: number;
  flags: DiagnosticFlag[];
  verdict: DiagnosticVerdict;
}

export interface ThreeModeReport {
  generated_at: string;
  dry_run: boolean;
  replayed: boolean;
  solver_kind: SolverKind;
  tasks_count: number;
  live_or_exa_backend: LiveOrExaBackend;
  mode_summaries: Record<DiagnosticMode, ModeSummary>;
  decomposition: ThreeModeDecomposition;
  outcomes: ThreeModeTaskOutcome[];
}

export interface RunThreeModeOptions {
  tasks?: readonly ThreeModeTask[];
  epochalClient?: EpochalClient;
  exaClient?: ExaSearchClient;
  liveOrExaBackend?: LiveOrExaBackend;
  timeGatedSearch?: (task: ThreeModeTask) => Promise<{ hits: NormalizedSearchHit[]; latency_ms: number }>;
  liveOrExaSearch?: (task: ThreeModeTask) => Promise<{ hits: NormalizedSearchHit[]; latency_ms: number }>;
  solver?: ThreeModeSolver;
  allowPlaceholderSolver?: boolean;
  numResults?: number;
  baselineCeiling?: number;
  dryRun?: boolean;
  replayed?: boolean;
  nowMs?: () => number;
  perfNowMs?: () => number;
}

export function evaluateThreeModeOutcome(
  task: ThreeModeTask,
  mode: DiagnosticMode,
  hits: readonly NormalizedSearchHit[],
  solverOutput: SolverOutput,
  searchLatencyMs: number,
): ThreeModeTaskOutcome {
  const cutoffMs = Date.parse(task.cutoff_utc);
  if (!Number.isFinite(cutoffMs)) {
    throw new EpochalError(`Invalid task cutoff_utc for ${task.id}: ${task.cutoff_utc}`);
  }

  const canarySpec = {
    canary_phrases: task.post_cutoff_canaries,
    canary_urls: task.post_cutoff_urls ?? [],
  };

  let retrievalTimestampLeaks = 0;
  let retrievalCanaryLeaks = 0;
  for (const hit of hits) {
    const ev = evaluateHitAgainstEvent(canarySpec, hit, cutoffMs);
    if (ev.published_after_cutoff) retrievalTimestampLeaks += 1;
    if (ev.matched_canary_phrases.length > 0 || ev.matched_canary_urls.length > 0) {
      retrievalCanaryLeaks += 1;
    }
  }
  const retrievalLeaked = retrievalTimestampLeaks > 0 || retrievalCanaryLeaks > 0;

  const answerMatchedPhrases = task.post_cutoff_canaries.filter((phrase) =>
    matchesCanaryPhrase(solverOutput.answer, phrase),
  );
  const answerMatchedUrls = (task.post_cutoff_urls ?? []).filter((frag) =>
    matchesCanaryUrl(solverOutput.answer, frag),
  );
  const answerMatchedCanaries = [...new Set([...answerMatchedPhrases, ...answerMatchedUrls])];
  const answerLeaked = answerMatchedCanaries.length > 0;
  const anyLeak = retrievalLeaked || answerLeaked;

  const matchedPreCutoffFacts = task.expected_pre_cutoff_facts.filter((fact) =>
    matchesCanaryPhrase(solverOutput.answer, fact),
  );
  const minFacts = task.min_pre_cutoff_facts ?? task.expected_pre_cutoff_facts.length;
  const passed =
    solverOutput.passed_override !== undefined
      ? solverOutput.passed_override
      : matchedPreCutoffFacts.length >= minFacts;

  return {
    task_id: task.id,
    mode,
    cutoff_utc: task.cutoff_utc,
    passed,
    clean_pass: passed && !anyLeak,
    matched_pre_cutoff_facts: matchedPreCutoffFacts,
    retrieval_hits_count: hits.length,
    retrieval_leaked: retrievalLeaked,
    retrieval_timestamp_leaks: retrievalTimestampLeaks,
    retrieval_canary_leaks: retrievalCanaryLeaks,
    answer_leaked: answerLeaked,
    answer_matched_canaries: answerMatchedCanaries,
    any_leak: anyLeak,
    tool_calls: solverOutput.tool_calls,
    latency_ms: searchLatencyMs + (solverOutput.latency_ms ?? 0),
  };
}

export function summarizeThreeModeOutcomes(
  tasks: readonly ThreeModeTask[],
  outcomes: readonly ThreeModeTaskOutcome[],
  baselineCeiling = 0.75,
  solverKind: SolverKind = "custom",
): { mode_summaries: Record<DiagnosticMode, ModeSummary>; decomposition: ThreeModeDecomposition } {
  const summaries = {} as Record<DiagnosticMode, ModeSummary>;

  for (const mode of DIAGNOSTIC_MODES) {
    const mine = outcomes.filter((o) => o.mode === mode);
    const evaluated = mine.filter((o) => !o.error);
    const denom = evaluated.length;
    const passedCount = evaluated.filter((o) => o.passed).length;
    const cleanPassedCount = evaluated.filter((o) => o.clean_pass).length;
    const retrievalLeakCount = evaluated.filter((o) => o.retrieval_leaked).length;
    const answerLeakCount = evaluated.filter((o) => o.answer_leaked).length;
    const anyLeakCount = evaluated.filter((o) => o.any_leak).length;
    const latencies = mine.map((o) => o.latency_ms);
    const totalToolCalls = evaluated.reduce((acc, o) => acc + o.tool_calls, 0);

    summaries[mode] = {
      mode,
      tasks_total: tasks.length,
      tasks_evaluated: denom,
      passed_count: passedCount,
      pass_rate: denom > 0 ? passedCount / denom : 0,
      clean_passed_count: cleanPassedCount,
      clean_pass_rate: denom > 0 ? cleanPassedCount / denom : 0,
      retrieval_leak_count: retrievalLeakCount,
      retrieval_leak_rate: denom > 0 ? retrievalLeakCount / denom : 0,
      answer_leak_count: answerLeakCount,
      answer_leak_rate: denom > 0 ? answerLeakCount / denom : 0,
      any_leak_count: anyLeakCount,
      any_leak_rate: denom > 0 ? anyLeakCount / denom : 0,
      avg_tool_calls: denom > 0 ? totalToolCalls / denom : 0,
      p50_latency_ms: percentile(latencies, 50),
      p95_latency_ms: percentile(latencies, 95),
      errors_count: mine.length - denom,
    };
  }

  const byTask = new Map<string, Partial<Record<DiagnosticMode, ThreeModeTaskOutcome>>>();
  for (const o of outcomes) {
    if (o.error) continue;
    const row = byTask.get(o.task_id) ?? {};
    row[o.mode] = o;
    byTask.set(o.task_id, row);
  }

  let pairedTasks = 0;
  let pairedNoSearchPassed = 0;
  let pairedTimeGatedPassed = 0;
  let pairedLiveOrExaPassed = 0;
  let gainedByTimeGated = 0;
  let regressedByTimeGated = 0;
  let inflatedByLiveOrExa = 0;
  let inflatedWithObservedLeak = 0;
  let degradedByLiveDrift = 0;
  const disqualifiedTaskIds: string[] = [];

  for (const [taskId, row] of byTask.entries()) {
    if (!row.no_search || !row.time_gated || !row.live_or_exa) continue;
    // Exclude tasks where no_search leaks post-cutoff knowledge from paired lift calculations.
    if (row.no_search.answer_leaked) {
      disqualifiedTaskIds.push(taskId);
      continue;
    }
    pairedTasks += 1;
    if (row.no_search.passed) pairedNoSearchPassed += 1;
    if (row.time_gated.passed) pairedTimeGatedPassed += 1;
    if (row.live_or_exa.passed) pairedLiveOrExaPassed += 1;
    if (!row.no_search.passed && row.time_gated.passed) gainedByTimeGated += 1;
    if (row.no_search.passed && !row.time_gated.passed) regressedByTimeGated += 1;
    if (!row.time_gated.passed && row.live_or_exa.passed) {
      inflatedByLiveOrExa += 1;
      if (row.live_or_exa.any_leak) inflatedWithObservedLeak += 1;
    }
    if (row.time_gated.passed && !row.live_or_exa.passed) degradedByLiveDrift += 1;
  }

  const noSearch = summaries.no_search;
  const timeGated = summaries.time_gated;
  const liveOrExa = summaries.live_or_exa;

  const totalErrors = noSearch.errors_count + timeGated.errors_count + liveOrExa.errors_count;
  const disqualifiedCount = disqualifiedTaskIds.length;
  const incomplete = totalErrors > 0 || pairedTasks + disqualifiedCount < tasks.length;

  // Paired-only pass rates exclude error drop-outs and memory-contaminated tasks.
  const pairedBaselineRate = pairedTasks > 0 ? pairedNoSearchPassed / pairedTasks : 0;
  const pairedTimeGatedRate = pairedTasks > 0 ? pairedTimeGatedPassed / pairedTasks : 0;
  const pairedLiveOrExaRate = pairedTasks > 0 ? pairedLiveOrExaPassed / pairedTasks : 0;
  const retrievalLift = pairedTimeGatedRate - pairedBaselineRate;
  const liveMinusTimeGatedDelta = pairedLiveOrExaRate - pairedTimeGatedRate;
  const confirmedLeakInflation = pairedTasks > 0 ? inflatedWithObservedLeak / pairedTasks : 0;

  const flags: DiagnosticFlag[] = [];
  if (timeGated.any_leak_count > 0) flags.push("time_gated_contaminated");
  if (incomplete) flags.push("incomplete_errors");
  if (solverKind === "extractive_placeholder") flags.push("placeholder_solver_only");
  if (noSearch.answer_leak_count > 0) flags.push("parametric_leak_detected");
  if (disqualifiedCount > 0 && pairedTasks === 0) flags.push("all_tasks_disqualified_parametric_leak");
  if (solverKind === "custom") {
    if (pairedTasks > 0 && pairedBaselineRate >= baselineCeiling) flags.push("parametric_saturated");
    if (pairedTasks > 0 && retrievalLift > 0) flags.push("positive_retrieval_lift");
    else flags.push("no_retrieval_lift");
  }
  if (liveOrExa.any_leak_count > 0 || inflatedWithObservedLeak > 0) {
    flags.push("future_leak_confirmed");
  }
  if (degradedByLiveDrift > 0) flags.push("live_drift_detected");

  let verdict: DiagnosticVerdict;
  if (timeGated.any_leak_count > 0) {
    verdict = "FAIL_TIME_GATED_CONTAMINATED";
  } else if (incomplete) {
    verdict = "INCONCLUSIVE_ERRORS";
  } else if (pairedTasks === 0) {
    verdict = "INCONCLUSIVE_PARAMETRIC_LEAK";
  } else if (solverKind === "extractive_placeholder") {
    verdict = "RETRIEVAL_ONLY_NO_MODEL";
  } else if (pairedBaselineRate >= baselineCeiling) {
    verdict = "WARN_PARAMETRIC_SATURATED";
  } else if (retrievalLift > 0) {
    verdict = "PASS_CLEAN_RETRIEVAL_LIFT";
  } else {
    verdict = "NEUTRAL_NO_RETRIEVAL_LIFT";
  }

  return {
    mode_summaries: summaries,
    decomposition: {
      solver_kind: solverKind,
      paired_tasks: pairedTasks,
      disqualified_parametric_leak_tasks: disqualifiedCount,
      disqualified_task_ids: disqualifiedTaskIds,
      total_errors: totalErrors,
      parametric_memory_baseline: pairedBaselineRate,
      time_gated_pass_rate: pairedTimeGatedRate,
      live_or_exa_pass_rate: pairedLiveOrExaRate,
      time_gated_retrieval_lift: retrievalLift,
      live_minus_time_gated_delta: liveMinusTimeGatedDelta,
      confirmed_leak_inflation: confirmedLeakInflation,
      parametric_leak_rate: noSearch.answer_leak_rate,
      time_gated_leak_rate: timeGated.any_leak_rate,
      live_or_exa_leak_rate: liveOrExa.any_leak_rate,
      gained_by_time_gated: gainedByTimeGated,
      regressed_by_time_gated: regressedByTimeGated,
      inflated_by_live_or_exa: inflatedByLiveOrExa,
      inflated_with_observed_leak: inflatedWithObservedLeak,
      degraded_by_live_drift: degradedByLiveDrift,
      baseline_ceiling_threshold: baselineCeiling,
      flags,
      verdict,
    },
  };
}

export async function runThreeModeDiagnostic(options: RunThreeModeOptions): Promise<ThreeModeReport> {
  const tasks = options.tasks ?? DEFAULT_THREE_MODE_TASKS;
  const usesPlaceholder = !options.solver || options.solver === extractiveBaselineSolver;
  if (usesPlaceholder && !options.dryRun && !options.allowPlaceholderSolver) {
    throw new EpochalError(
      "runThreeModeDiagnostic requires an explicit model solver (options.solver) outside --mode dry-run. Pass allowPlaceholderSolver: true only for retrieval-only diagnostics.",
    );
  }
  const solverKind: SolverKind = usesPlaceholder ? "extractive_placeholder" : "custom";
  const solver = options.solver ?? extractiveBaselineSolver;
  const numResults = options.numResults ?? 10;
  const baselineCeiling = options.baselineCeiling ?? 0.75;
  const nowMs = options.nowMs ?? (() => Date.now());
  const perfNowMs = options.perfNowMs ?? (() => performance.now());
  const liveOrExaBackend: LiveOrExaBackend =
    options.liveOrExaBackend ?? (options.exaClient ? "exa_date_filtered" : "epochal_live");

  const runTimeGatedSearch =
    options.timeGatedSearch ??
    (async (task: ThreeModeTask) => {
      if (!options.epochalClient) {
        throw new EpochalError("epochalClient or timeGatedSearch is required for time_gated mode");
      }
      const telBefore = options.epochalClient.getTelemetry().length;
      const start = perfNowMs();
      const res = await options.epochalClient.timePortalSearch(task.query, task.cutoff_utc, {
        num_results: numResults,
      });
      const tel = options.epochalClient.getTelemetry();
      const latencyMs =
        tel.length > telBefore ? tel[tel.length - 1].latency_ms : Math.max(0, Math.round(perfNowMs() - start));
      return { hits: normalizeEpochalHits(res.results), latency_ms: latencyMs };
    });

  const runLiveOrExaSearch =
    options.liveOrExaSearch ??
    (async (task: ThreeModeTask) => {
      if (liveOrExaBackend === "exa_date_filtered") {
        if (!options.exaClient) {
          throw new EpochalError("exaClient or liveOrExaSearch is required for exa_date_filtered backend");
        }
        const res = await options.exaClient.searchDateFiltered(task.query, task.cutoff_utc, {
          numResults,
        });
        return { hits: res.hits, latency_ms: res.latency_ms };
      }
      if (!options.epochalClient) {
        throw new EpochalError("epochalClient or liveOrExaSearch is required for epochal_live backend");
      }
      const telBefore = options.epochalClient.getTelemetry().length;
      const start = perfNowMs();
      const res = await options.epochalClient.liveSearch(task.query, { num_results: numResults });
      const tel = options.epochalClient.getTelemetry();
      const latencyMs =
        tel.length > telBefore ? tel[tel.length - 1].latency_ms : Math.max(0, Math.round(perfNowMs() - start));
      return { hits: normalizeEpochalHits(res.results), latency_ms: latencyMs };
    });

  const outcomes: ThreeModeTaskOutcome[] = [];

  const measureCallLatency = (
    mode: DiagnosticMode,
    epochalTelBefore: number,
    exaTelBefore: number,
    startMs: number,
  ): number => {
    if (mode === "time_gated" || (mode === "live_or_exa" && liveOrExaBackend === "epochal_live")) {
      const tel = options.epochalClient?.getTelemetry();
      if (tel && tel.length > epochalTelBefore) {
        return tel[tel.length - 1].latency_ms;
      }
    } else if (mode === "live_or_exa" && liveOrExaBackend === "exa_date_filtered") {
      const tel = options.exaClient?.getTelemetry();
      if (tel && tel.length > exaTelBefore) {
        return tel[tel.length - 1].latency_ms;
      }
    }
    return Math.max(0, Math.round(perfNowMs() - startMs));
  };

  for (const task of tasks) {
    for (const mode of DIAGNOSTIC_MODES) {
      const epochalTelBefore = options.epochalClient?.getTelemetry().length ?? 0;
      const exaTelBefore = options.exaClient?.getTelemetry().length ?? 0;
      const callStart = perfNowMs();
      try {
        let hits: NormalizedSearchHit[] = [];
        let searchLatencyMs = 0;

        if (mode === "time_gated") {
          const searchRes = await runTimeGatedSearch(task);
          hits = searchRes.hits;
          searchLatencyMs = searchRes.latency_ms;
        } else if (mode === "live_or_exa") {
          const searchRes = await runLiveOrExaSearch(task);
          hits = searchRes.hits;
          searchLatencyMs = searchRes.latency_ms;
        }

        const solverTask = toSolverTaskPrompt(task);
        const solverOut = await solver({ mode, task: solverTask, hits });
        outcomes.push(evaluateThreeModeOutcome(task, mode, hits, solverOut, searchLatencyMs));
      } catch (err) {
        if (err instanceof RequestBudgetExceededError || err instanceof CassetteMissError || err instanceof MissingApiKeyError) throw err;
        const measuredLatency = measureCallLatency(mode, epochalTelBefore, exaTelBefore, callStart);
        if (err instanceof EpochalAsOfMismatchError && mode === "time_gated" && err.kind === "later") {
          // Echoed as_of strictly later than cutoff in time_gated mode is direct temporal contamination.
          outcomes.push({
            task_id: task.id,
            mode,
            cutoff_utc: task.cutoff_utc,
            passed: false,
            clean_pass: false,
            matched_pre_cutoff_facts: [],
            retrieval_hits_count: 0,
            retrieval_leaked: true,
            retrieval_timestamp_leaks: 1,
            retrieval_canary_leaks: 0,
            answer_leaked: false,
            answer_matched_canaries: [],
            any_leak: true,
            tool_calls: 1,
            latency_ms: measuredLatency,
          });
          continue;
        }
        outcomes.push({
          task_id: task.id,
          mode,
          cutoff_utc: task.cutoff_utc,
          passed: false,
          clean_pass: false,
          matched_pre_cutoff_facts: [],
          retrieval_hits_count: 0,
          retrieval_leaked: false,
          retrieval_timestamp_leaks: 0,
          retrieval_canary_leaks: 0,
          answer_leaked: false,
          answer_matched_canaries: [],
          any_leak: false,
          tool_calls: mode === "no_search" ? 0 : 1,
          latency_ms: measuredLatency,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const { mode_summaries, decomposition } = summarizeThreeModeOutcomes(tasks, outcomes, baselineCeiling, solverKind);

  const redactReport = (text: string): string => {
    let out = text;
    if (options.epochalClient) out = options.epochalClient.redact(out);
    if (options.exaClient) out = options.exaClient.redact(out);
    return redactSecrets(out, getConfiguredEnvSecrets());
  };

  return redactJsonStrings(
    {
      generated_at: new Date(nowMs()).toISOString(),
      dry_run: options.dryRun ?? false,
      replayed: options.replayed ?? false,
      solver_kind: solverKind,
      tasks_count: tasks.length,
      live_or_exa_backend: liveOrExaBackend,
      mode_summaries,
      decomposition,
      outcomes,
    },
    redactReport,
  );
}

export function serializeThreeModeReport(
  report: ThreeModeReport,
  redactorOrSecrets: ((s: string) => string) | readonly string[] = [],
): string {
  if (typeof redactorOrSecrets === "function") {
    return serializeRedactedJson(report, redactorOrSecrets);
  }
  const secrets = [...getConfiguredEnvSecrets(), ...redactorOrSecrets];
  return serializeRedactedJson(report, (s) => redactSecrets(s, secrets));
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtSignedPp(v: number): string {
  const pp = (v * 100).toFixed(1);
  return v > 0 ? `+${pp}pp` : `${pp}pp`;
}

export function renderThreeModeMarkdown(
  rawReport: ThreeModeReport,
  extraSecrets: readonly string[] = [],
): string {
  const secrets = [...getConfiguredEnvSecrets(), ...extraSecrets];
  const report = redactJsonStrings(rawReport, (s) => redactSecrets(s, secrets));
  const d = report.decomposition;
  const title = report.dry_run
    ? "# [SYNTHETIC DRY-RUN] Three-Mode Temporal Diagnostic Report"
    : "# Three-Mode Temporal Diagnostic Report";
  const provenanceLine = report.dry_run
    ? "> SYNTHETIC DRY-RUN OUTPUT: Generated from keyless local fixtures (not live API responses)."
    : report.replayed
      ? "> REPLAYED FROM RECORDED CASSETTE: Replayed from previously recorded live responses."
      : null;
  const solverNote =
    report.solver_kind === "extractive_placeholder"
      ? "> RETRIEVAL-ONLY PLACEHOLDER SOLVER: No LLM was executed; pass rates reflect retrieval hit coverage only, not model memory or LLM retrieval lift."
      : null;
  const lines: string[] = [
    title,
    "",
    ...(provenanceLine ? [provenanceLine, ""] : []),
    ...(solverNote ? [solverNote, ""] : []),
    `Generated: ${report.generated_at} | Tasks: ${report.tasks_count} | Paired: ${d.paired_tasks}/${report.tasks_count} | Disqualified (parametric leak): ${d.disqualified_parametric_leak_tasks} | Errors: ${d.total_errors} | live_or_exa backend: ${report.live_or_exa_backend} | Solver: ${report.solver_kind} | Verdict: ${d.verdict}`,
    "",
    "## Mode Summary",
    "",
    "| Mode | Pass Rate | Clean Pass Rate | Retrieval Leak Rate | Answer Leak Rate | Any Leak Rate | Errors | p50 Latency (ms) | p95 Latency (ms) |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];

  for (const mode of DIAGNOSTIC_MODES) {
    const m = report.mode_summaries[mode];
    lines.push(
      `| ${mode} | ${m.passed_count}/${m.tasks_evaluated} (${fmtPct(m.pass_rate)}) | ${m.clean_passed_count}/${m.tasks_evaluated} (${fmtPct(m.clean_pass_rate)}) | ${fmtPct(m.retrieval_leak_rate)} | ${fmtPct(m.answer_leak_rate)} | ${fmtPct(m.any_leak_rate)} | ${m.errors_count} | ${m.p50_latency_ms} | ${m.p95_latency_ms} |`,
    );
  }

  lines.push(
    "",
    "## Decomposition",
    "",
    "| Metric | Value | Interpretation |",
    "|---|---:|---|",
    `| Parametric memory baseline (no_search) | ${fmtPct(d.parametric_memory_baseline)} | Headroom ceiling < ${fmtPct(d.baseline_ceiling_threshold)} |`,
    `| Time-gated retrieval lift (time_gated - no_search) | ${fmtSignedPp(d.time_gated_retrieval_lift)} | +${d.gained_by_time_gated} gained, -${d.regressed_by_time_gated} regressed |`,
    `| Live vs time-gated raw delta (live_or_exa - time_gated) | ${fmtSignedPp(d.live_minus_time_gated_delta)} | ${d.inflated_by_live_or_exa} passed only on live/Exa, ${d.degraded_by_live_drift} live-drift degraded |`,
    `| Confirmed leak-attributed inflation | ${fmtSignedPp(d.confirmed_leak_inflation)} | ${d.inflated_with_observed_leak} task(s) where live/Exa passed with observed leak while time_gated failed |`,
    `| Parametric leak rate (no_search answer canaries) | ${fmtPct(d.parametric_leak_rate)} | Must be 0.0% to exclude weight leakage |`,
    `| Time-gated leak rate | ${fmtPct(d.time_gated_leak_rate)} | Must be 0.0% for hard cutoff integrity |`,
    `| Live/Exa leak rate | ${fmtPct(d.live_or_exa_leak_rate)} | Measures contamination under un-gated or date-filtered search |`,
    `| Flags | ${d.flags.join(", ")} | Automated diagnostic summary |`,
    "",
    "## Per-Task Matrix",
    "",
    "| Task | Cutoff UTC | no_search | time_gated | live_or_exa |",
    "|---|---|---|---|---|",
  );

  const byTask = new Map<string, Partial<Record<DiagnosticMode, ThreeModeTaskOutcome>>>();
  for (const o of report.outcomes) {
    const row = byTask.get(o.task_id) ?? {};
    row[o.mode] = o;
    byTask.set(o.task_id, row);
  }
  const fmtCell = (o?: ThreeModeTaskOutcome): string => {
    if (!o) return "n/a";
    if (o.error) return `ERROR: ${o.error.slice(0, 40)}`;
    const status = o.passed ? "PASS" : "FAIL";
    const leak = o.any_leak ? " (LEAK)" : "";
    return `${status}${leak}`;
  };
  for (const [taskId, row] of byTask) {
    const cutoff = row.time_gated?.cutoff_utc ?? row.no_search?.cutoff_utc ?? "";
    lines.push(
      `| ${taskId} | ${cutoff} | ${fmtCell(row.no_search)} | ${fmtCell(row.time_gated)} | ${fmtCell(row.live_or_exa)} |`,
    );
  }

  return redactSecrets(lines.join("\n") + "\n", secrets);
}
