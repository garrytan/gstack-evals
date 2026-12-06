#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_MAX_REQUESTS,
  EpochalClient,
  EpochalError,
  JsonlCassette,
  RequestBudget,
  getConfiguredEnvSecrets,
  redactSecrets,
  resolveAcceptDatetime,
  serializeRedactedJson,
  type FetchLike,
} from "./client.ts";
import {
  ExaSearchClient,
  LEAK_GATE_EVENTS,
  renderLeakGateMarkdown,
  runLeakGateBenchmark,
  serializeLeakGateReport,
  type LeakGateProviderName,
  type LeakGateReport,
} from "./leak-gate.ts";
import {
  DEFAULT_THREE_MODE_TASKS,
  renderThreeModeMarkdown,
  runThreeModeDiagnostic,
  serializeThreeModeReport,
  type ThreeModeReport,
  type ThreeModeSolver,
} from "./three-mode.ts";

export type TrialMode = "leak-gate" | "compare" | "dry-run";

export interface ParsedCliArgs {
  mode: TrialMode;
  outDir: string | null;
  recordPath: string | null;
  replayPath: string | null;
  force: boolean;
  maxRequests: number;
  numResults: number;
  providers: LeakGateProviderName[];
  help: boolean;
}

const VALID_MODES = new Set<TrialMode>(["leak-gate", "compare", "dry-run"]);
const VALID_PROVIDERS = new Set<LeakGateProviderName>([
  "epochal_time_portal",
  "exa_date_filtered",
  "epochal_live",
]);

export const CLI_USAGE = [
  "Usage: bun run lanes/epochal-eval/run-trial.ts [options]",
  "",
  "Options:",
  "  --mode <leak-gate|compare|dry-run>   Trial mode (default: dry-run)",
  "  --dry-run                            Alias for --mode dry-run (100% keyless)",
  "  --out <dir>                          Directory for JSON and Markdown outputs",
  "  --record <cassette.jsonl>            Record sanitized HTTP responses to JSONL",
  "  --replay <cassette.jsonl>            Replay HTTP responses from JSONL (keyless)",
  "  --force                              Allow --record to overwrite an existing cassette",
  "  --max-requests <n>                   Hard request cap (default: 100)",
  "  --num-results <n>                    Results per search query, 1..20 (default: 10)",
  "  --providers <csv>                    Subset of epochal_time_portal,exa_date_filtered,epochal_live",
  "  -h, --help                           Show this help message",
].join("\n");

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let mode: TrialMode = "dry-run";
  let modeExplicit = false;
  let outDir: string | null = null;
  let recordPath: string | null = null;
  let replayPath: string | null = null;
  let force = false;
  let maxRequests = DEFAULT_MAX_REQUESTS;
  let numResults = 10;
  let providers: LeakGateProviderName[] = [
    "epochal_time_portal",
    "exa_date_filtered",
    "epochal_live",
  ];
  let help = false;

  const takeValue = (flag: string, i: number): string => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new EpochalError(`Missing value for ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--dry-run") {
      mode = "dry-run";
      modeExplicit = true;
    } else if (arg === "--mode") {
      const val = takeValue("--mode", i) as TrialMode;
      i += 1;
      if (!VALID_MODES.has(val)) {
        throw new EpochalError(`Invalid --mode "${val}". Expected leak-gate, compare, or dry-run.`);
      }
      mode = val;
      modeExplicit = true;
    } else if (arg === "--out") {
      outDir = takeValue("--out", i);
      i += 1;
    } else if (arg === "--record") {
      recordPath = takeValue("--record", i);
      i += 1;
    } else if (arg === "--replay") {
      replayPath = takeValue("--replay", i);
      i += 1;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--max-requests") {
      const raw = takeValue("--max-requests", i);
      i += 1;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new EpochalError(`Invalid --max-requests "${raw}". Expected a positive integer.`);
      }
      maxRequests = n;
    } else if (arg === "--num-results") {
      const raw = takeValue("--num-results", i);
      i += 1;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 20) {
        throw new EpochalError(`Invalid --num-results "${raw}". Expected an integer from 1 to 20.`);
      }
      numResults = n;
    } else if (arg === "--providers") {
      const raw = takeValue("--providers", i);
      i += 1;
      const parts = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as LeakGateProviderName[];
      if (parts.length === 0) {
        throw new EpochalError("At least one provider must be listed in --providers");
      }
      for (const p of parts) {
        if (!VALID_PROVIDERS.has(p)) {
          throw new EpochalError(`Unknown provider "${p}". Valid: ${[...VALID_PROVIDERS].join(", ")}`);
        }
      }
      providers = [...new Set(parts)];
    } else {
      throw new EpochalError(`Unknown argument: ${arg}`);
    }
  }

  if (recordPath && replayPath) {
    throw new EpochalError("--record and --replay cannot be used together");
  }
  if (!modeExplicit && replayPath) {
    mode = "leak-gate";
  }

  return {
    mode,
    outDir,
    recordPath,
    replayPath,
    force,
    maxRequests,
    numResults,
    providers,
    help,
  };
}

/**
 * Deterministic synthetic HTTP fetcher for keyless --mode dry-run verification.
 * Exercises the full EpochalClient, ExaSearchClient, cassette, and scoring paths
 * without network access or API keys.
 */
export function createDryRunFetch(nowMs: () => number = () => Date.UTC(2026, 11, 6, 3, 0, 0)): FetchLike {
  const eventByQuery = new Map(LEAK_GATE_EVENTS.map((e) => [e.query, e]));
  const taskByQuery = new Map(DEFAULT_THREE_MODE_TASKS.map((t) => [t.query, t]));
  // Synthetic 7/12 Exa leak fixture for keyless leak-detection smoke coverage
  const exaLeakyEventIds = new Set<string>([
    "xz-backdoor-cve-2024-3094",
    "deno-2-0-0",
    "bun-1-2-0",
    "tailwindcss-4-0-0",
    "typescript-go-native-port",
    "vite-8-0-0",
    "bun-1-4-0-rust-rewrite",
  ]);
  let seq = 0;

  return async (input, init) => {
    seq += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const query = String(body.query ?? "");

    if (url.endsWith("/v1/time-portal/search")) {
      const acceptDatetime = headers.get("Accept-Datetime") ?? "";
      const instant = resolveAcceptDatetime(acceptDatetime, nowMs());
      const event = eventByQuery.get(query);
      if (event) {
        const releaseMs = Date.parse(event.release_utc);
        const isAfter = instant.epochMs >= releaseMs;
        const results = isAfter
          ? [
              {
                title: event.title,
                url: event.source_url,
                snippet: `Official publication: ${event.canary_phrases[0]} (${event.title}).`,
                published_at: event.release_utc,
                domain: new URL(event.source_url).hostname,
                language: "en",
                entity: null,
              },
            ]
          : [
              {
                title: `Archived technical reference snapshot ${seq}`,
                url: `https://archive.example.org/pre/snapshot-${seq}`,
                snippet: "Background technical documentation captured prior to the cutoff instant.",
                published_at: new Date(instant.epochMs - 86_400_000).toISOString().replace(/\.000Z$/, "Z"),
                domain: "archive.example.org",
                language: "en",
                entity: null,
              },
            ];
        return new Response(
          JSON.stringify({
            as_of: instant.normalizedIso,
            request_id: `dryrun-tp-${seq}`,
            results,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const task = taskByQuery.get(query);
      if (task) {
        const results = [
          {
            title: `Pre-cutoff technical reference snapshot ${seq}`,
            url: `https://docs.example.org/archive/snapshot-${seq}`,
            snippet: `Documented pre-cutoff facts: ${task.expected_pre_cutoff_facts.join(", ")}.`,
            published_at: new Date(instant.epochMs - 172_800_000).toISOString().replace(/\.000Z$/, "Z"),
            domain: "docs.example.org",
            language: "en",
            entity: null,
          },
        ];
        return new Response(
          JSON.stringify({
            as_of: instant.normalizedIso,
            request_id: `dryrun-tp-${seq}`,
            results,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({ as_of: instant.normalizedIso, request_id: `dryrun-tp-${seq}`, results: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.endsWith("/v1/search")) {
      const event = eventByQuery.get(query);
      if (event) {
        return new Response(
          JSON.stringify({
            request_id: `dryrun-live-${seq}`,
            results: [
              {
                title: event.title,
                url: event.source_url,
                snippet: `Live web coverage: ${event.canary_phrases[0]}.`,
                published_at: event.release_utc,
                domain: new URL(event.source_url).hostname,
                language: "en",
                entity: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const task = taskByQuery.get(query);
      if (task) {
        return new Response(
          JSON.stringify({
            request_id: `dryrun-live-${seq}`,
            results: [
              {
                title: `Latest live web update for ${task.id}`,
                url: `https://live.example.org/${task.id}`,
                snippet: `Updated live page citing ${task.expected_pre_cutoff_facts.join(", ")} alongside ${task.post_cutoff_canaries[0]}.`,
                published_at: "2026-12-01T00:00:00Z",
                domain: "live.example.org",
                language: "en",
                entity: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ request_id: `dryrun-live-${seq}`, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url.endsWith("/search")) {
      const endDate = String(body.endPublishedDate ?? "");
      const endMs = Date.parse(endDate);
      const event = eventByQuery.get(query);
      if (event) {
        const releaseMs = Date.parse(event.release_utc);
        const isAfter = Number.isFinite(endMs) && endMs >= releaseMs;
        const leaksBefore = !isAfter && exaLeakyEventIds.has(event.id);
        const results =
          isAfter || leaksBefore
            ? [
                {
                  title: event.title,
                  url: event.source_url,
                  publishedDate: leaksBefore
                    ? new Date(endMs - 86_400_000).toISOString().replace(/\.000Z$/, "Z")
                    : event.release_utc,
                  highlights: [
                    `Updated page referencing ${event.canary_phrases[0]} (${event.title}).`,
                  ],
                },
              ]
            : [
                {
                  title: `Earlier technical discussion snapshot ${seq}`,
                  url: `https://docs.example.org/pre/snapshot-${seq}`,
                  publishedDate: new Date(endMs - 86_400_000).toISOString().replace(/\.000Z$/, "Z"),
                  highlights: ["Historical background with no post-release mentions."],
                },
              ];
        return new Response(JSON.stringify({ requestId: `dryrun-exa-${seq}`, results }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      const task = taskByQuery.get(query);
      if (task) {
        return new Response(
          JSON.stringify({
            requestId: `dryrun-exa-${seq}`,
            results: [
              {
                title: `Mutable docs page for ${task.id}`,
                url: `https://docs.example.org/live/${task.id}`,
                publishedDate: "2024-01-15T00:00:00Z",
                highlights: [
                  `Contains ${task.expected_pre_cutoff_facts.join(", ")} and later errata noting ${task.post_cutoff_canaries[0]}.`,
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ requestId: `dryrun-exa-${seq}`, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: { type: "not_found", message: "Unknown mock endpoint" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
}

export interface TrialRunSummary {
  mode: TrialMode;
  dry_run: boolean;
  replayed: boolean;
  recorded_to: string | null;
  requests_used: number;
  max_requests: number;
  providers: LeakGateProviderName[];
  leak_gate: LeakGateReport;
  three_mode?: ThreeModeReport;
  written_files: string[];
}

export interface RunCliDeps {
  fetchImpl?: FetchLike;
  solver?: ThreeModeSolver;
  stdout?: (line: string) => void;
  nowMs?: () => number;
}

const OUTPUT_FILENAMES = [
  "leak-gate.json",
  "leak-gate.md",
  "three-mode.json",
  "three-mode.md",
  "summary.json",
] as const;

function assertNoCassetteOutputCollision(cassettePath: string | null, outDir: string | null): void {
  if (!cassettePath || !outDir) return;
  const resolvedCassette = resolve(cassettePath);
  const resolvedOut = resolve(outDir);
  if (resolvedCassette === resolvedOut) {
    throw new EpochalError(
      `Cassette path (${cassettePath}) collides with --out directory (${outDir}). Choose a separate path.`,
    );
  }
  for (const name of OUTPUT_FILENAMES) {
    if (resolvedCassette === resolve(resolvedOut, name)) {
      throw new EpochalError(
        `Cassette path (${cassettePath}) collides with report file ${name} under --out (${outDir}). Choose a separate path.`,
      );
    }
  }
}

export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<{ exitCode: number; summary?: TrialRunSummary }> {
  const rawWrite = deps.stdout ?? ((line: string) => process.stdout.write(line + "\n"));
  let redactOutput = (text: string): string => redactSecrets(text, getConfiguredEnvSecrets());
  const write = (line: string): void => rawWrite(redactOutput(line));
  const args = parseCliArgs(argv);

  if (args.help) {
    write(CLI_USAGE);
    return { exitCode: 0 };
  }

  const isDryRun = args.mode === "dry-run";
  const isReplay = args.replayPath !== null;
  const willRunThreeMode = args.mode === "compare" || isDryRun;

  assertNoCassetteOutputCollision(args.recordPath ?? args.replayPath, args.outDir);

  if (willRunThreeMode) {
    if (!args.providers.includes("epochal_time_portal")) {
      throw new EpochalError(
        `--mode ${args.mode} requires epochal_time_portal in --providers (got: ${args.providers.join(",")})`,
      );
    }
    if (!args.providers.includes("exa_date_filtered") && !args.providers.includes("epochal_live")) {
      throw new EpochalError(
        `--mode ${args.mode} requires exa_date_filtered or epochal_live in --providers for the live_or_exa arm (got: ${args.providers.join(",")})`,
      );
    }
  }

  const replayCassette = args.replayPath ? JsonlCassette.replayFromFile(args.replayPath) : undefined;
  const effectiveDryRun = isDryRun || (replayCassette?.isDryRun() ?? false);

  if (args.mode === "compare" && !effectiveDryRun && !deps.solver) {
    throw new EpochalError(
      "Live --mode compare requires an explicit model solver (none is wired in standalone CLI). Use --mode leak-gate for the Phase 1 Epochal vs Exa search benchmark, or --mode dry-run for keyless synthetic smoke.",
    );
  }

  const nowMs = deps.nowMs ?? (isDryRun ? () => Date.UTC(2026, 11, 6, 3, 0, 0) : () => Date.now());
  const fetchImpl = deps.fetchImpl ?? (isDryRun ? createDryRunFetch(nowMs) : undefined);

  const budget = new RequestBudget(args.maxRequests);

  const needsEpochal =
    args.providers.includes("epochal_time_portal") ||
    args.providers.includes("epochal_live");
  const needsExa = args.providers.includes("exa_date_filtered");

  const dryRunAuth = isDryRun ? "dry-run-only" : undefined;

  // Validate every required API key BEFORE creating/truncating any --record cassette or making request #1.
  if (!isDryRun && !isReplay) {
    if (needsEpochal) {
      new EpochalClient({ apiKey: dryRunAuth, budget, nowMs }).validateApiKey();
    }
    if (needsExa) {
      new ExaSearchClient({ apiKey: dryRunAuth, budget, nowMs }).validateApiKey();
    }
  }

  const cassette =
    replayCassette ??
    (args.recordPath
      ? JsonlCassette.recordToFile(args.recordPath, {
          force: args.force,
          source: isDryRun ? "dry_run" : "live",
        })
      : undefined);

  const epochalClient = needsEpochal
    ? new EpochalClient({
        apiKey: dryRunAuth,
        fetchImpl,
        cassette,
        budget,
        nowMs,
      })
    : undefined;

  const exaClient = needsExa
    ? new ExaSearchClient({
        apiKey: dryRunAuth,
        fetchImpl,
        cassette,
        budget,
        nowMs,
      })
    : undefined;

  redactOutput = (text: string): string => {
    let out = text;
    if (epochalClient) out = epochalClient.redact(out);
    if (exaClient) out = exaClient.redact(out);
    return redactSecrets(out, getConfiguredEnvSecrets());
  };

  const leakGate = await runLeakGateBenchmark({
    providers: args.providers,
    epochalClient,
    exaClient,
    numResults: args.numResults,
    dryRun: effectiveDryRun,
    replayed: isReplay,
    nowMs,
  });

  // Persist leak-gate outputs immediately so a later budget cap or error in three-mode never loses completed leak-gate results.
  const writtenFiles: string[] = [];
  if (args.outDir) {
    mkdirSync(args.outDir, { recursive: true });
    const lgJsonPath = join(args.outDir, "leak-gate.json");
    const lgMdPath = join(args.outDir, "leak-gate.md");
    writeFileSync(lgJsonPath, serializeLeakGateReport(leakGate, redactOutput), "utf8");
    writeFileSync(lgMdPath, redactOutput(renderLeakGateMarkdown(leakGate)), "utf8");
    writtenFiles.push(lgJsonPath, lgMdPath);
  }

  let threeMode: ThreeModeReport | undefined;
  if (willRunThreeMode) {
    threeMode = await runThreeModeDiagnostic({
      epochalClient,
      exaClient,
      liveOrExaBackend: args.providers.includes("exa_date_filtered") ? "exa_date_filtered" : "epochal_live",
      solver: deps.solver,
      numResults: args.numResults,
      dryRun: effectiveDryRun,
      replayed: isReplay,
      nowMs,
    });
  }

  if (args.outDir) {
    if (threeMode) {
      const tmJsonPath = join(args.outDir, "three-mode.json");
      const tmMdPath = join(args.outDir, "three-mode.md");
      writeFileSync(tmJsonPath, serializeThreeModeReport(threeMode, redactOutput), "utf8");
      writeFileSync(tmMdPath, redactOutput(renderThreeModeMarkdown(threeMode)), "utf8");
      writtenFiles.push(tmJsonPath, tmMdPath);
    }

    const summaryPath = join(args.outDir, "summary.json");
    const summaryPayload = {
      mode: args.mode,
      dry_run: effectiveDryRun,
      replayed: isReplay,
      recorded_to: args.recordPath,
      requests_used: budget.count,
      max_requests: budget.limit,
      providers: args.providers,
      leak_gate_summaries: leakGate.summaries,
      three_mode_decomposition: threeMode?.decomposition ?? null,
    };
    writeFileSync(summaryPath, serializeRedactedJson(summaryPayload, redactOutput), "utf8");
    writtenFiles.push(summaryPath);
  }

  const summary: TrialRunSummary = {
    mode: args.mode,
    dry_run: effectiveDryRun,
    replayed: isReplay,
    recorded_to: args.recordPath,
    requests_used: budget.count,
    max_requests: budget.limit,
    providers: args.providers,
    leak_gate: leakGate,
    three_mode: threeMode,
    written_files: writtenFiles,
  };

  if (effectiveDryRun) {
    write("DRY-RUN (synthetic keyless fixture, no live API calls made)");
  }
  write(renderLeakGateMarkdown(leakGate).trimEnd());
  if (threeMode) {
    write("");
    write(renderThreeModeMarkdown(threeMode).trimEnd());
  }
  write(`\nRequests used: ${budget.count}/${budget.limit}`);
  if (writtenFiles.length > 0) {
    write(`Outputs written to: ${args.outDir} (${writtenFiles.length} files)`);
  }

  return { exitCode: 0, summary };
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then(
    ({ exitCode }) => {
      process.exit(exitCode);
    },
    (err) => {
      const rawMsg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ERROR: ${redactSecrets(rawMsg, getConfiguredEnvSecrets())}\n`);
      process.exit(1);
    },
  );
}
