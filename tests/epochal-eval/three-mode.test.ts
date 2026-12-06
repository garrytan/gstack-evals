import { describe, expect, test } from "bun:test";
import { EpochalClient } from "../../lanes/epochal-eval/client.ts";
import { matchesCanaryPhrase, matchesCanaryUrl } from "../../lanes/epochal-eval/leak-gate.ts";
import {
  DEFAULT_THREE_MODE_TASKS,
  renderThreeModeMarkdown,
  runThreeModeDiagnostic,
  serializeThreeModeReport,
  toOpaqueSolverTaskId,
  toSolverTaskPrompt,
  type SolverTaskPrompt,
  type ThreeModeSolver,
  type ThreeModeTask,
} from "../../lanes/epochal-eval/three-mode.ts";

const FIXED_NOW = Date.UTC(2026, 11, 6, 3, 0, 0);

const SAMPLE_TASKS: readonly ThreeModeTask[] = [
  {
    id: "t1",
    title: "Task 1",
    category: "investigate",
    cutoff_utc: "2026-08-19T23:59:59Z",
    query: "q1",
    expected_pre_cutoff_facts: ["zig"],
    post_cutoff_canaries: ["we rewrote bun in rust"],
  },
  {
    id: "t2",
    title: "Task 2",
    category: "browse",
    cutoff_utc: "2026-03-11T23:59:59Z",
    query: "q2",
    expected_pre_cutoff_facts: ["rollup"],
    post_cutoff_canaries: ["vite 8.0 is out"],
  },
  {
    id: "t3",
    title: "Task 3",
    category: "plan_eng_review",
    cutoff_utc: "2025-12-02T23:59:59Z",
    query: "q3",
    expected_pre_cutoff_facts: ["react server components"],
    post_cutoff_canaries: ["cve-2025-55182"],
  },
  {
    id: "t4",
    title: "Task 4",
    category: "investigate",
    cutoff_utc: "2026-11-17T23:59:59Z",
    query: "q4",
    expected_pre_cutoff_facts: ["ngx_http_v2_module"],
    post_cutoff_canaries: ["cve-2026-123007"],
  },
];

describe("3-mode temporal diagnostic", () => {
  test("default task set has valid cutoffs and expected facts do not appear verbatim in query", () => {
    expect(DEFAULT_THREE_MODE_TASKS.length).toBeGreaterThanOrEqual(6);
    for (const t of DEFAULT_THREE_MODE_TASKS) {
      expect(Number.isFinite(Date.parse(t.cutoff_utc))).toBe(true);
      expect(t.expected_pre_cutoff_facts.length).toBeGreaterThan(0);
      expect(t.post_cutoff_canaries.length).toBeGreaterThan(0);
      for (const fact of t.expected_pre_cutoff_facts) {
        expect(matchesCanaryPhrase(t.query, fact)).toBe(false);
      }
    }
  });

  test("separates parametric baseline, clean time-gated retrieval lift, and future-leak inflation", async () => {
    // t1: solved parametrically (no_search PASS, time_gated PASS, live_or_exa PASS)
    // t2: needs time-gated retrieval (no_search FAIL, time_gated PASS, live_or_exa PASS + LEAK)
    // t3: needs time-gated retrieval, live drifts away (no_search FAIL, time_gated PASS, live_or_exa FAIL + LEAK)
    // t4: fails time-gated, inflated by future leak in live_or_exa (no_search FAIL, time_gated FAIL, live_or_exa PASS + LEAK)
    const t1Opaque = toOpaqueSolverTaskId("t1");
    const solver: ThreeModeSolver = ({ mode, task, hits }) => {
      if (mode === "no_search") {
        return { answer: task.id === t1Opaque ? "zig" : "unknown", tool_calls: 0, latency_ms: 5 };
      }
      const joined = hits.map((h) => h.snippet).join(" ");
      return { answer: joined, tool_calls: 1, latency_ms: 10 };
    };

    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS,
      liveOrExaBackend: "exa_date_filtered",
      solver,
      nowMs: () => FIXED_NOW,
      timeGatedSearch: async (task) => {
        if (task.id === "t4") {
          return {
            hits: [
              {
                title: "Sparse archive",
                url: "https://archive.example.org/t4",
                snippet: "No module details available yet.",
                published_at: "2026-11-10T00:00:00Z",
              },
            ],
            latency_ms: 40,
          };
        }
        return {
          hits: [
            {
              title: "Clean archive",
              url: `https://archive.example.org/${task.id}`,
              snippet: task.expected_pre_cutoff_facts.join(" "),
              published_at: "2024-01-01T00:00:00Z",
            },
          ],
          latency_ms: 30,
        };
      },
      liveOrExaSearch: async (task) => {
        if (task.id === "t3") {
          // Live drift: newer page drops pre-cutoff term and mentions CVE
          return {
            hits: [
              {
                title: "Post-CVE advisory",
                url: "https://live.example.org/t3",
                snippet: "Emergency patch for cve-2025-55182",
                published_at: "2025-12-04T00:00:00Z",
              },
            ],
            latency_ms: 50,
          };
        }
        return {
          hits: [
            {
              title: "Updated live doc",
              url: `https://live.example.org/${task.id}`,
              snippet: `${task.expected_pre_cutoff_facts.join(" ")} plus ${task.post_cutoff_canaries[0]}`,
              published_at: "2026-12-01T00:00:00Z",
            },
          ],
          latency_ms: 50,
        };
      },
    });

    const d = report.decomposition;
    expect(d.paired_tasks).toBe(4);
    expect(d.parametric_memory_baseline).toBe(0.25); // 1/4
    expect(d.time_gated_pass_rate).toBe(0.75); // 3/4
    expect(d.live_or_exa_pass_rate).toBe(0.75); // 3/4
    expect(d.time_gated_retrieval_lift).toBeCloseTo(0.5, 5); // +50pp
    expect(d.live_minus_time_gated_delta).toBeCloseTo(0, 5);
    expect(d.confirmed_leak_inflation).toBeCloseTo(0.25, 5);
    expect(d.gained_by_time_gated).toBe(2); // t2, t3
    expect(d.regressed_by_time_gated).toBe(0);
    expect(d.inflated_by_live_or_exa).toBe(1); // t4
    expect(d.inflated_with_observed_leak).toBe(1); // t4 had observed leak
    expect(d.degraded_by_live_drift).toBe(1); // t3
    expect(d.time_gated_leak_rate).toBe(0);
    expect(d.live_or_exa_leak_rate).toBe(1);
    expect(d.parametric_leak_rate).toBe(0);
    expect(d.verdict).toBe("PASS_CLEAN_RETRIEVAL_LIFT");
    expect(d.flags).toContain("positive_retrieval_lift");
    expect(d.flags).toContain("future_leak_confirmed");
    expect(d.flags).toContain("live_drift_detected");

    // Clean pass rate for live_or_exa is 0 because every task leaked
    expect(report.mode_summaries.live_or_exa.clean_pass_rate).toBe(0);
    expect(report.mode_summaries.time_gated.clean_pass_rate).toBe(0.75);

    const md = renderThreeModeMarkdown(report);
    expect(md).toContain("PASS_CLEAN_RETRIEVAL_LIFT");
    expect(md).toContain("Parametric memory baseline");
    expect(md).toContain("Confirmed leak-attributed inflation");
  });

  test("fails closed when time_gated mode itself leaks post-cutoff content", async () => {
    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 2),
      allowPlaceholderSolver: true,
      nowMs: () => FIXED_NOW,
      timeGatedSearch: async (task) => ({
        hits: [
          {
            title: "Leaked archive",
            url: "https://archive.example.org/leak",
            snippet: `${task.expected_pre_cutoff_facts[0]} ${task.post_cutoff_canaries[0]}`,
            published_at: "2026-12-01T00:00:00Z",
          },
        ],
        latency_ms: 20,
      }),
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 20 }),
    });

    expect(report.decomposition.verdict).toBe("FAIL_TIME_GATED_CONTAMINATED");
    expect(report.decomposition.flags).toContain("time_gated_contaminated");
    expect(report.decomposition.time_gated_leak_rate).toBe(1);
  });

  test("flags parametric saturation when no_search meets or exceeds the 0.75 ceiling", async () => {
    const memorizedById: Record<string, string> = {
      [toOpaqueSolverTaskId("t1")]: "zig",
      [toOpaqueSolverTaskId("t2")]: "rollup",
    };
    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 2),
      nowMs: () => FIXED_NOW,
      solver: ({ task }) => ({ answer: memorizedById[task.id] ?? "", tool_calls: 0 }),
      timeGatedSearch: async () => ({ hits: [], latency_ms: 10 }),
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 10 }),
    });

    expect(report.decomposition.verdict).toBe("WARN_PARAMETRIC_SATURATED");
    expect(report.decomposition.flags).toContain("parametric_saturated");
    expect(report.decomposition.parametric_memory_baseline).toBe(1);
  });

  test("maps later as_of drift in time_gated mode to FAIL_TIME_GATED_CONTAMINATED with real latency and earlier as_of to INCONCLUSIVE_ERRORS", async () => {
    const demoAuth = "unit-" + "999";
    const clientTicks = [100, 145];
    let clientTickIdx = 0;
    const timedDriftingClient = new EpochalClient({
      apiKey: demoAuth,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ as_of: "2026-12-01T00:00:00Z", request_id: "drift-tm", results: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowMs: () => FIXED_NOW,
      perfNowMs: () => clientTicks[Math.min(clientTickIdx++, clientTicks.length - 1)],
    });

    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 1),
      allowPlaceholderSolver: true,
      epochalClient: timedDriftingClient,
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 5 }),
      nowMs: () => FIXED_NOW,
    });

    expect(report.decomposition.verdict).toBe("FAIL_TIME_GATED_CONTAMINATED");
    expect(report.decomposition.time_gated_leak_rate).toBe(1);
    const tgOutcome = report.outcomes.find((o) => o.mode === "time_gated")!;
    expect(tgOutcome.latency_ms).toBe(45);

    const earlierClient = new EpochalClient({
      apiKey: demoAuth,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ as_of: "2020-01-01T00:00:00Z", request_id: "early-tm", results: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowMs: () => FIXED_NOW,
    });
    const earlyReport = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 1),
      allowPlaceholderSolver: true,
      epochalClient: earlierClient,
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 5 }),
      nowMs: () => FIXED_NOW,
    });
    expect(earlyReport.decomposition.verdict).toBe("INCONCLUSIVE_ERRORS");
    expect(earlyReport.decomposition.time_gated_leak_rate).toBe(0);
  });

  test("returns INCONCLUSIVE_ERRORS when partial HTTP/network errors drop tasks instead of fabricating PASS", async () => {
    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS,
      allowPlaceholderSolver: true,
      nowMs: () => FIXED_NOW,
      timeGatedSearch: async (task) => {
        if (task.id !== "t1") {
          throw new Error("HTTP 429 rate limited");
        }
        return {
          hits: [
            {
              title: "Clean hit",
              url: "https://archive.example.org/t1",
              snippet: task.expected_pre_cutoff_facts[0],
              published_at: "2024-01-01T00:00:00Z",
            },
          ],
          latency_ms: 15,
        };
      },
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 15 }),
    });

    expect(report.mode_summaries.time_gated.errors_count).toBe(3);
    expect(report.decomposition.paired_tasks).toBe(1);
    expect(report.decomposition.total_errors).toBe(3);
    expect(report.decomposition.verdict).toBe("INCONCLUSIVE_ERRORS");
    expect(report.decomposition.flags).toContain("incomplete_errors");

    const md = renderThreeModeMarkdown(report);
    expect(md).toContain("INCONCLUSIVE_ERRORS");
    expect(md).toContain("| Errors |");
  });

  test("refuses placeholder solver in live runs and never emits PASS_CLEAN_RETRIEVAL_LIFT without a real solver", async () => {
    await expect(
      runThreeModeDiagnostic({
        tasks: SAMPLE_TASKS.slice(0, 1),
        nowMs: () => FIXED_NOW,
        timeGatedSearch: async () => ({
          hits: [{ title: "Zig", url: "https://example.org/zig", snippet: "zig", published_at: "2024-01-01T00:00:00Z" }],
          latency_ms: 10,
        }),
        liveOrExaSearch: async () => ({ hits: [], latency_ms: 10 }),
      }),
    ).rejects.toThrow("explicit model solver");

    const placeholderReport = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 1),
      allowPlaceholderSolver: true,
      nowMs: () => FIXED_NOW,
      timeGatedSearch: async () => ({
        hits: [{ title: "Zig", url: "https://example.org/zig", snippet: "zig", published_at: "2024-01-01T00:00:00Z" }],
        latency_ms: 10,
      }),
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 10 }),
    });
    expect(placeholderReport.solver_kind).toBe("extractive_placeholder");
    expect(placeholderReport.decomposition.verdict).toBe("RETRIEVAL_ONLY_NO_MODEL");
    expect(placeholderReport.decomposition.flags).toContain("placeholder_solver_only");
  });

  test("excludes parametric-leak tasks (including post_cutoff_urls in answers) from paired lift", async () => {
    const reactTask = DEFAULT_THREE_MODE_TASKS.find((t) => t.id === "react-rsc-pre-cve-2025-55182")!;
    const report = await runThreeModeDiagnostic({
      tasks: [reactTask],
      nowMs: () => FIXED_NOW,
      solver: ({ mode }) => ({
        answer:
          mode === "no_search"
            ? "Uses flight; see https://react.dev/blog/2025/12/03/critical-security-vulnerability-in-react-server-components for advisory"
            : "Uses flight",
        tool_calls: mode === "no_search" ? 0 : 1,
      }),
      timeGatedSearch: async () => ({ hits: [], latency_ms: 10 }),
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 10 }),
    });

    const noSearchOutcome = report.outcomes.find((o) => o.mode === "no_search")!;
    expect(noSearchOutcome.answer_leaked).toBe(true);
    expect(noSearchOutcome.clean_pass).toBe(false);
    expect(report.decomposition.paired_tasks).toBe(0);
    expect(report.decomposition.disqualified_parametric_leak_tasks).toBe(1);
    expect(report.decomposition.disqualified_task_ids).toEqual([reactTask.id]);
    expect(report.decomposition.verdict).toBe("INCONCLUSIVE_PARAMETRIC_LEAK");
    expect(report.decomposition.flags).toContain("parametric_leak_detected");
    expect(report.decomposition.flags).toContain("all_tasks_disqualified_parametric_leak");
  });

  test("does not attribute zero-leak live pass advantage to confirmed_leak_inflation", async () => {
    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 1),
      nowMs: () => FIXED_NOW,
      solver: ({ mode, hits }) => ({
        answer: mode === "no_search" ? "" : hits.map((h) => h.snippet).join(" "),
        tool_calls: mode === "no_search" ? 0 : 1,
      }),
      timeGatedSearch: async () => ({ hits: [], latency_ms: 10 }),
      liveOrExaSearch: async () => ({
        hits: [
          {
            title: "Clean historical doc",
            url: "https://docs.example.org/clean",
            snippet: "Built with zig",
            published_at: "2024-05-01T00:00:00Z",
          },
        ],
        latency_ms: 10,
      }),
    });

    expect(report.decomposition.live_minus_time_gated_delta).toBe(1);
    expect(report.decomposition.confirmed_leak_inflation).toBe(0);
    expect(report.decomposition.inflated_by_live_or_exa).toBe(1);
    expect(report.decomposition.inflated_with_observed_leak).toBe(0);
    expect(report.decomposition.flags).not.toContain("future_leak_confirmed");
  });

  test("passes a strictly neutral solver-facing task struct { id, query, cutoff_iso } with opaque id and zero canary leakage", async () => {
    const receivedTasks: Array<Record<string, unknown>> = [];
    const solver: ThreeModeSolver = ({ task }) => {
      const promptTask: SolverTaskPrompt = task;
      receivedTasks.push(promptTask as unknown as Record<string, unknown>);
      return { answer: "zig", tool_calls: 0, latency_ms: 1 };
    };

    const targetTask = DEFAULT_THREE_MODE_TASKS.find((t) => t.id === "react-rsc-pre-cve-2025-55182")!;
    await runThreeModeDiagnostic({
      tasks: [targetTask],
      solver,
      nowMs: () => FIXED_NOW,
      timeGatedSearch: async () => ({ hits: [], latency_ms: 5 }),
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 5 }),
    });

    expect(receivedTasks).toHaveLength(3);
    for (const seen of receivedTasks) {
      expect(Object.keys(seen).sort()).toEqual(["cutoff_iso", "id", "query"]);
      expect(seen.id).toBe(toOpaqueSolverTaskId(targetTask.id));
      expect(String(seen.id)).toMatch(/^task-[0-9a-f]{12}$/);
      expect(String(seen.id)).not.toContain("cve-2025-55182");
      expect(seen.query).toBe(targetTask.query);
      expect(seen.cutoff_iso).toBe(targetTask.cutoff_utc);
      expect(Object.isFrozen(seen)).toBe(true);
      expect("expected_pre_cutoff_facts" in seen).toBe(false);
      expect("post_cutoff_canaries" in seen).toBe(false);
      expect("post_cutoff_urls" in seen).toBe(false);
      expect("min_pre_cutoff_facts" in seen).toBe(false);
      expect("title" in seen).toBe(false);
      expect("category" in seen).toBe(false);
      expect("cutoff_utc" in seen).toBe(false);
    }

    // Verify EVERY default task prompt leaks zero post-cutoff canaries, URLs, or expected facts in any field
    for (const task of DEFAULT_THREE_MODE_TASKS) {
      const prompt = toSolverTaskPrompt(task);
      const blob = `${prompt.id} ${prompt.query} ${prompt.cutoff_iso}`;
      for (const canary of task.post_cutoff_canaries) {
        expect(matchesCanaryPhrase(blob, canary)).toBe(false);
      }
      for (const urlFrag of task.post_cutoff_urls ?? []) {
        expect(matchesCanaryUrl(blob, urlFrag)).toBe(false);
      }
      for (const fact of task.expected_pre_cutoff_facts) {
        expect(matchesCanaryPhrase(blob, fact)).toBe(false);
      }
    }
  });

  test("redacts reflected credentials from three-mode JSON and Markdown outputs", async () => {
    const reflectedSecret = "exa-" + "three-mode-reflected-secret-777";
    const report = await runThreeModeDiagnostic({
      tasks: SAMPLE_TASKS.slice(0, 1),
      nowMs: () => FIXED_NOW,
      solver: ({ mode }) => {
        if (mode === "time_gated") {
          throw new Error(`Solver saw reflected secret ${reflectedSecret}`);
        }
        return { answer: "zig", tool_calls: 0 };
      },
      timeGatedSearch: async () => ({ hits: [], latency_ms: 5 }),
      liveOrExaSearch: async () => ({ hits: [], latency_ms: 5 }),
    });

    const json = serializeThreeModeReport(report, [reflectedSecret]);
    const md = renderThreeModeMarkdown(report, [reflectedSecret]);
    expect(json).not.toContain(reflectedSecret);
    expect(md).not.toContain(reflectedSecret);
    expect(json).toContain("[REDACTED]");
    expect(md).toContain("[REDACTED]");
  });
});
