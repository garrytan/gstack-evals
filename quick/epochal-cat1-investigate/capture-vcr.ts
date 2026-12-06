#!/usr/bin/env bun
// Copyright (c) 2026 Garry Tan. MIT License.
// Captures or keylessly verifies Epochal Time Portal search + structured-fetch JSONL VCR snapshots
// for all 6 Category 1 historical regression tasks under a hard <= 40 HTTP request cap.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  EpochalClient,
  JsonlCassette,
  RequestBudget,
  getConfiguredEnvSecrets,
  redactSecrets,
  serializeRedactedJson,
} from "../../lanes/epochal-eval/client.ts";
import { ALL_CAT1_TASKS } from "./tasks/index.ts";
import {
  auditTaskCassetteCoverage,
  evaluateSearchResponseLeaks,
  evaluateStructuredFetchQuality,
  type TaskCassetteAudit,
} from "./vcr-proxy.ts";

export const HARD_MAX_LIVE_REQUESTS = 40;
export const ESTIMATED_SEARCH_COST_USD = 0.01;
export const ESTIMATED_FETCH_COST_USD = 0.002;

export interface CaptureManifest {
  readonly generated_at_utc: string;
  readonly mode: "record" | "replay";
  readonly hard_request_cap: number;
  readonly requests_used: number;
  readonly estimated_api_spend_usd: number;
  readonly tasks_total: number;
  readonly tasks_usable: number;
  readonly tasks_with_leaks: number;
  readonly secret_hygiene_clean: boolean;
  readonly cassette_sha256: string;
  readonly cassette_bytes: number;
  readonly audits: readonly TaskCassetteAudit[];
}

export function verifyCassetteSecretHygiene(rawText: string): { clean: boolean; findings: string[] } {
  const findings: string[] = [];
  const secrets = getConfiguredEnvSecrets();
  for (const s of secrets) {
    if (s.length >= 8 && rawText.includes(s)) {
      findings.push("raw_env_secret_detected");
    }
  }
  if (/\bek_[A-Za-z0-9_-]{12,}/.test(rawText)) {
    findings.push("epochal_token_pattern_detected");
  }
  if (/"x-api-key"\s*:\s*"(?!\[REDACTED\])[^"]+"/i.test(rawText)) {
    findings.push("unredacted_x_api_key_header");
  }
  if (/"authorization"\s*:\s*"(?!\[REDACTED\])[^"]+"/i.test(rawText)) {
    findings.push("unredacted_authorization_header");
  }
  return { clean: findings.length === 0, findings };
}

export async function runVcrReplayAudit(cassettePath: string): Promise<CaptureManifest> {
  const abs = resolve(cassettePath);
  const cassette = JsonlCassette.replayFromFile(abs);
  const raw = readFileSync(abs, "utf8");
  const hygiene = verifyCassetteSecretHygiene(raw);
  const audits: TaskCassetteAudit[] = [];

  for (const task of ALL_CAT1_TASKS) {
    audits.push(await auditTaskCassetteCoverage(task, cassette));
  }

  return {
    generated_at_utc: new Date().toISOString(),
    mode: "replay",
    hard_request_cap: HARD_MAX_LIVE_REQUESTS,
    requests_used: 0,
    estimated_api_spend_usd: 0,
    tasks_total: ALL_CAT1_TASKS.length,
    tasks_usable: audits.filter((a) => a.ok).length,
    tasks_with_leaks: audits.filter((a) => a.total_leaks > 0).length,
    secret_hygiene_clean: hygiene.clean,
    cassette_sha256: createHash("sha256").update(raw).digest("hex"),
    cassette_bytes: Buffer.byteLength(raw, "utf8"),
    audits,
  };
}

export async function runLiveVcrCapture(opts: {
  cassettePath: string;
  maxRequests?: number;
  force?: boolean;
}): Promise<CaptureManifest> {
  const maxReq = opts.maxRequests ?? HARD_MAX_LIVE_REQUESTS;
  if (!Number.isInteger(maxReq) || maxReq < 1 || maxReq > HARD_MAX_LIVE_REQUESTS) {
    throw new Error(`maxRequests must be an integer between 1 and ${HARD_MAX_LIVE_REQUESTS}, got ${maxReq}`);
  }

  const abs = resolve(opts.cassettePath);
  if (!opts.force && existsSync(abs)) {
    throw new Error(`Cassette already exists at ${abs}; pass --force to refresh atomically`);
  }

  // Validate credentials BEFORE creating or modifying any file on disk.
  const preflightBudget = new RequestBudget(maxReq);
  const preflightClient = new EpochalClient({ budget: preflightBudget });
  preflightClient.validateApiKey();

  mkdirSync(dirname(abs), { recursive: true });
  const tmpAbs = `${abs}.tmp-${process.pid}-${Date.now()}`;
  const cassette = JsonlCassette.recordToFile(tmpAbs, { force: true, source: "live" });
  const budget = new RequestBudget(maxReq);
  const client = new EpochalClient({ cassette, budget });

  let searchCalls = 0;
  let fetchCalls = 0;

  try {
    for (const task of ALL_CAT1_TASKS) {
      for (const qSpec of task.grader.verified_queries) {
        const res = await client.timePortalSearch(qSpec.query, task.cutoff_iso, {
          num_results: qSpec.num_results,
          languages: [...qSpec.languages],
        });
        searchCalls += 1;
        const check = evaluateSearchResponseLeaks(
          res,
          task.cutoff_iso,
          task.grader.post_cutoff_canaries,
          task.grader.post_cutoff_urls,
        );
        if (check.temporal_leaks.length > 0) {
          throw new Error(`Temporal leak on ${task.id} search: ${check.temporal_leaks.join(", ")}`);
        }
      }

      for (const fSpec of task.grader.verified_fetches) {
        const res = await client.timePortalFetch(fSpec.url, task.cutoff_iso, {
          format: "structured",
          max_characters: fSpec.max_characters,
        });
        fetchCalls += 1;
        const check = evaluateStructuredFetchQuality(fSpec.url, res, task.cutoff_iso, {
          minChars: fSpec.min_chars,
          expectedHost: fSpec.expected_host,
          canaries: task.grader.post_cutoff_canaries,
          canaryUrls: task.grader.post_cutoff_urls,
        });
        if (!check.ok) {
          throw new Error(`Fetch quality gate failed on ${task.id} (${fSpec.url}): ${check.reasons.join(", ")}`);
        }
      }
    }

    // Re-verify the staged temp cassette keylessly BEFORE atomically replacing destination.
    const replay = await runVcrReplayAudit(tmpAbs);
    if (replay.tasks_usable !== replay.tasks_total || replay.tasks_with_leaks > 0 || !replay.secret_hygiene_clean) {
      throw new Error("Recorded cassette failed replay/hygiene verification; existing cassette left untouched");
    }
    renameSync(tmpAbs, abs);

    const estimatedUsd = Number(
      (searchCalls * ESTIMATED_SEARCH_COST_USD + fetchCalls * ESTIMATED_FETCH_COST_USD).toFixed(4),
    );
    return {
      ...replay,
      mode: "record",
      requests_used: budget.count,
      estimated_api_spend_usd: estimatedUsd,
    };
  } catch (err) {
    if (existsSync(tmpAbs)) {
      rmSync(tmpAbs, { force: true });
    }
    throw err;
  }
}

export function assertDistinctManifestPath(cassettePath: string, manifestPath: string): void {
  const casAbs = resolve(cassettePath);
  const manAbs = resolve(manifestPath);
  if (casAbs === manAbs) {
    throw new Error(`E_USAGE: --manifest path (${manAbs}) must not overwrite the cassette file (${casAbs})`);
  }
  if (existsSync(casAbs) && existsSync(manAbs) && realpathSync(casAbs) === realpathSync(manAbs)) {
    throw new Error(`E_USAGE: --manifest path (${manAbs}) resolves to the same file as cassette (${casAbs})`);
  }
}

export function parseCaptureArgs(argv: readonly string[]): {
  mode: "record" | "replay";
  cassettePath: string;
  manifestPath?: string;
  maxRequests: number;
  force: boolean;
} {
  let mode: "record" | "replay" = "replay";
  let cassettePath = "";
  let manifestPath: string | undefined;
  let maxRequests = HARD_MAX_LIVE_REQUESTS;
  let force = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--record") {
      mode = "record";
      cassettePath = argv[++i] ?? "";
    } else if (arg === "--replay") {
      mode = "replay";
      cassettePath = argv[++i] ?? "";
    } else if (arg === "--manifest") {
      manifestPath = argv[++i];
    } else if (arg === "--max-requests") {
      maxRequests = Number.parseInt(argv[++i] ?? "", 10);
    } else if (arg === "--force") {
      force = true;
    } else {
      throw new Error(`E_USAGE: Unknown argument: ${arg}`);
    }
  }

  if (!cassettePath) {
    throw new Error("E_USAGE: Provide --replay <cassette.jsonl> or --record <cassette.jsonl>");
  }
  if (manifestPath) {
    assertDistinctManifestPath(cassettePath, manifestPath);
  }
  return { mode, cassettePath, manifestPath, maxRequests, force };
}

if (import.meta.main) {
  const secrets = getConfiguredEnvSecrets();
  const redact = (s: string) => redactSecrets(s, secrets);
  try {
    const args = parseCaptureArgs(process.argv.slice(2));
    const manifest =
      args.mode === "record"
        ? await runLiveVcrCapture({
            cassettePath: args.cassettePath,
            maxRequests: args.maxRequests,
            force: args.force,
          })
        : await runVcrReplayAudit(args.cassettePath);

    const json = serializeRedactedJson(manifest, redact);
    if (args.manifestPath) {
      const outPath = resolve(args.manifestPath);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, json + "\n", "utf8");
    }
    console.log(json);
    if (manifest.tasks_usable !== manifest.tasks_total || manifest.tasks_with_leaks > 0 || !manifest.secret_hygiene_clean) {
      process.exitCode = 1;
    }
  } catch (err) {
    const msg = redact(err instanceof Error ? err.message : String(err));
    const prefixed = /^E_[A-Z0-9_]+:/.test(msg) ? msg : `E_SMOKE_FAILED: ${msg}`;
    console.error(prefixed);
    process.exitCode = 1;
  }
}
