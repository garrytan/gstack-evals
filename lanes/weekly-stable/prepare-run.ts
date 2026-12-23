// Copyright (c) 2026 Garry Tan. MIT License.
// The weekly stable number's prepare step for every weekly wing (Opus, Sol, and Neon), which L1's part machinery runs for
// each part, relaunch and attempt 2 (plan.ts names it as every weekly item's prepareRun):
// - Lane B's prepare-run.ts runs with the same arguments and env (for Sol, plus part R's Codex 0.170.0 task setup).
// - proxy.json is generated from lanes/weekly-stable/proxy.ts (derived directly from src/runner/pricing/prices.ts), carrying
//   only the route and model entry that wing needs so launch.sh ships only that wing's API key.
// - Every job.json agent is unpinned from frozen laneb_agent.py / laneb_b2_codex.py and rewritten to the weekly-stable
//   eval-subject-immune agents in quick/laneb/runner/agent/laneb_weekly.py (laneb-weekly-claude for Opus and OpenRouter Neon;
//   laneb-weekly-codex for Sol in Codex CLI at effort high via src/adapters/codex/driver.ts codexArgs/codexEnv).
//   bun lanes/weekly-stable/prepare-run.ts <run dir> <job name> <models csv> <arms csv> <arm tar dir> <attempts> <concurrent>
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { codexArgs, codexEnv } from "../../src/adapters/codex/driver.ts";
import { CODEX_BIN, CODEX_HOME, HOSTS, QUESTION_REPLY, sha256 } from "../test-first/pins.ts";
import { PROXY_SLOT } from "../test-first/prepare-run.ts";
import { runPreflightSelftest, type PreflightProvider, type SelftestReport, type SelftestRunner } from "../../src/rig/preflight-gate.ts";
import { armOfLabel, ASTRA_CATALOG, ASTRA_TASK_SETUP, ASTRA_TASK_SETUP_REL, CLAUDE_CODE, CODEX, isCodexModel, MODEL_KEYS, MODELS, OPUS_RUNTIME_STAGES, OPUS_RUNTIME_STAGES_REL, REPO, tarNameOf, WEEKLY, WEEKLY_CLAUDE_AGENT, WEEKLY_CODEX_AGENT, type ModelKey } from "./pins.ts";
import { weeklyProxyConfig } from "./proxy.ts";

const DROP = ["max_output_tokens", "sdk_max_turns", "system_prompt", "gstack_hooks", "told_skill"];
const KEEP = ["skip_install", "arm", "arm_tar", "arm_sha256", "upstream_model", "session_cap_usd", "persona_path", "wrapper_path", "session_kind", "closing_line", "strip_snapshot", "repo_dir"];
const prepErr = (m: string): never => { throw new Error("E_WEEKLY_PREPARE " + m); };
type Manifest = { gstack?: { sha: string } | null; tree: { digest: string }; prompt_input?: { sha256: string }; astra_prompt_input?: { sha256: string } };

/** Resolves a model id from cells.*.json to its weekly wing key. */
export function modelKeyOfId(modelId: string): ModelKey {
  const key = MODEL_KEYS.find((k) => MODELS[k].id === modelId);
  return key ?? prepErr("this prepare step runs weekly models only (" + MODEL_KEYS.map((k) => MODELS[k].id).join(", ") + "), not " + modelId);
}

/** Weekly Codex CLI argv, resume argv and env built directly from the shared Codex driver (Sol or opt-in Astra with baked model_catalog_json). */
export function weeklyCodexSession(gstack: boolean, effort?: string, model: "sol" | "astra" = "sol") {
  const M = MODELS[model];
  const o = {
    model: M.id,
    provider: "openai" as const,
    proxy: { baseUrl: "http://__GATEWAY__:8787", slot: PROXY_SLOT, token: "" },
    effort: effort ?? M.effort,
    bin: CODEX_BIN,
    settings: { allow_login_shell: false, ...(model === "astra" ? { model_catalog_json: ASTRA_CATALOG.path } : {}) },
    hookTrust: gstack,
  };
  return {
    argv: codexArgs(o),
    resume: codexArgs(o, "__THREAD__"),
    env: codexEnv({ proxy: { ...o.proxy, token: "__SESSION_TOKEN__" }, ...(gstack ? { sessionKind: "unattended" as const } : {}) }),
  };
}

/** One Lane B agent entry rewritten to the unpinned eval-subject-immune weekly Codex agent for a weekly Sol or Astra arm. */
export function codexAgent(agent: { name: string; import_path: string; kwargs: Record<string, unknown> }, manifest: Manifest, effort?: string, expectedModel: "sol" | "astra" = "sol") {
  const k = agent.kwargs, a = armOfLabel(String(k.arm ?? ""));
  if (!a || a.model !== expectedModel) return prepErr("job.json names arm " + JSON.stringify(k.arm) + ", not one of the weekly " + (expectedModel === "astra" ? "Astra" : "Sol") + " arms");
  const extra = Object.keys(k).filter((x) => !KEEP.includes(x) && !DROP.includes(x));
  if (extra.length) prepErr("the " + k.arm + " agent carries kwargs the weekly Codex agent does not take: " + extra.join(", "));
  if (k.told_skill) prepErr(k.arm + " is told skill " + JSON.stringify(k.told_skill) + "; no weekly arm types a skill");
  const gstack = a.arm !== "none";
  if (gstack && !manifest.gstack?.sha) prepErr(k.arm + "'s manifest pins no gstack sha");
  const promptSha = expectedModel === "astra" ? manifest.astra_prompt_input?.sha256 : manifest.prompt_input?.sha256;
  if (expectedModel === "astra" && gstack && !promptSha) prepErr(k.arm + "'s manifest pins no astra_prompt_input sha256 for gpt-6.3-astra");
  const s = weeklyCodexSession(gstack, effort ?? MODELS[expectedModel].effort, expectedModel);
  return {
    ...agent, name: WEEKLY_CODEX_AGENT.name, import_path: WEEKLY_CODEX_AGENT.import_path,
    kwargs: {
      ...Object.fromEntries(KEEP.filter((x) => x in k).map((x) => [x, k[x]])),
      codex_bin: CODEX_BIN, codex_argv: s.argv, codex_resume_argv: s.resume, codex_env: s.env, codex_home: CODEX_HOME, hook_trust: gstack,
      gstack_config: gstack ? "/root/gstack/bin/gstack-config" : "", gstack_pin: gstack ? manifest.gstack!.sha : "", arm_tree_sha256: manifest.tree.digest, prompt_input_sha256: promptSha ?? "", question_reply: QUESTION_REPLY,
    },
  };
}

/** One Lane B agent entry rewritten to the unpinned eval-subject-immune weekly Claude Code agent for an Opus or OpenRouter Neon arm. */
export function claudeAgent(agent: { name: string; import_path: string; kwargs: Record<string, unknown> }, expectedModel: "opus" | "neon") {
  const k = agent.kwargs, a = armOfLabel(String(k.arm ?? ""));
  if (!a || a.model !== expectedModel) prepErr("job.json names arm " + JSON.stringify(k.arm) + ", not one of the weekly " + expectedModel + " arms");
  if (k.told_skill) prepErr(k.arm + " is told skill " + JSON.stringify(k.told_skill) + "; no weekly arm types a skill");
  return {
    ...agent,
    name: WEEKLY_CLAUDE_AGENT.name,
    import_path: WEEKLY_CLAUDE_AGENT.import_path,
  };
}

/** Rewrite a prepared weekly run dir for any wing: dynamic proxy.json from prices.ts, eval-subject-immune weekly agents, and manifest metadata. */
export function weeklyRun(run: string, model: ModelKey, manifests = join(REPO, "quick/laneb", WEEKLY.armManifests), solEffort?: string) {
  const solEff = solEffort ?? process.env.WEEKLY_SOL_EFFORT ?? MODELS.sol.effort;
  const effort = model === "sol" ? solEff : MODELS[model].effort;
  const proxyJson = JSON.stringify(weeklyProxyConfig(model), null, 2) + "\n";
  writeFileSync(join(run, "proxy.json"), proxyJson);
  const job = JSON.parse(readFileSync(join(run, "job.json"), "utf8"));
  if (isCodexModel(model)) {
    job.agents = job.agents.map((x: any) => {
      const parsed = armOfLabel(String(x.kwargs?.arm ?? ""));
      const mfName = parsed ? tarNameOf(model, parsed.arm) : String(x.kwargs?.arm ?? "");
      return codexAgent(x, JSON.parse(readFileSync(join(manifests, mfName + ".json"), "utf8")), effort ?? MODELS[model].effort, model);
    });
  } else {
    job.agents = job.agents.map((x: any) => claudeAgent(x, model));
  }
  writeFileSync(join(run, "job.json"), JSON.stringify(job, null, 2) + "\n");
  const m = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
  m.proxy_config_sha256 = sha256(readFileSync(join(run, "proxy.json")));
  const M = MODELS[model];
  const agentImport = isCodexModel(model) ? WEEKLY_CODEX_AGENT.import_path : WEEKLY_CLAUDE_AGENT.import_path;
  m.weekly = {
    wing: model,
    model: M.id,
    host: M.host,
    route: M.route,
    ...(M.providerPin ? { provider: M.providerPin } : {}),
    effort,
    allowance_usd: M.allowanceUsd,
    agent: agentImport,
    ...(model === "opus" || model === "neon" ? { claude_code: CLAUDE_CODE[model] } : {}),
    ...(model === "opus" ? { runtime_stages: OPUS_RUNTIME_STAGES_REL, runtime_stages_sha256: OPUS_RUNTIME_STAGES.sha256 } : {}),
    eval_subject_immunity: true,
    auto_escalate: "off",
    proxy_config: "lanes/weekly-stable/proxy.ts",
  };
  if (model === "sol") {
    m.weekly_sol = {
      host: "codex",
      proxy_config: "lanes/weekly-stable/proxy.ts",
      task_setup_sha256: HOSTS.codex.taskSetup.sha256,
      agent: WEEKLY_CODEX_AGENT.import_path,
      codex: CODEX.version,
      codex_bin: CODEX_BIN,
      model: MODELS.sol.id,
      effort,
      question_reply_sha256: sha256(QUESTION_REPLY),
    };
  }
  if (model === "neon") {
    m.weekly_neon = {
      host: "claude-code",
      route: MODELS.neon.route,
      provider: MODELS.neon.providerPin,
      proxy_config: "lanes/weekly-stable/proxy.ts",
      agent: WEEKLY_CLAUDE_AGENT.import_path,
      model: MODELS.neon.id,
      allowance_usd: MODELS.neon.allowanceUsd,
      effort: MODELS.neon.effort,
    };
  }
  if (model === "astra") {
    m.weekly_astra = {
      host: "codex",
      proxy_config: "lanes/weekly-stable/proxy.ts",
      task_setup: ASTRA_TASK_SETUP_REL,
      task_setup_sha256: ASTRA_TASK_SETUP.sha256,
      model_catalog_json: ASTRA_CATALOG.path,
      model_catalog_sha256: ASTRA_CATALOG.sha256,
      agent: WEEKLY_CODEX_AGENT.import_path,
      codex: CODEX.version,
      codex_bin: CODEX_BIN,
      model: MODELS.astra.id,
      allowance_usd: MODELS.astra.allowanceUsd,
      effort,
      question_reply_sha256: sha256(QUESTION_REPLY),
    };
  }
  writeFileSync(join(run, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
}

/** Provider required for a weekly wing (never GEMINI_API_KEY; Neon runs via OpenRouter google-vertex). */
export function weeklyProvidersForModel(model: ModelKey): PreflightProvider[] {
  const route = MODELS[model].route;
  if (route === "anthropic" || route === "openai" || route === "openrouter") return [route];
  return prepErr("unsupported weekly route " + JSON.stringify(route) + " for model " + model);
}

/**
 * Keyless ($0 API) pre-prepare verification: runs Check A (planted-bug selftest) and confirms the
 * generated weekly proxy config routes only through the expected provider without requiring GEMINI_API_KEY.
 */
export async function verifyWeeklyPreparePreflight(
  model: ModelKey,
  opts: { selftest?: SelftestRunner } = {},
): Promise<SelftestReport> {
  const cfg = weeklyProxyConfig(model);
  const expectedRoute = MODELS[model].route;
  const routes = Object.keys(cfg.routes);
  if (routes.length !== 1 || routes[0] !== expectedRoute) {
    throw new Error("E_PREFLIGHT_SELFTEST weekly proxy config for " + model + " must expose only route " + expectedRoute + ", got " + routes.join(", "));
  }
  if (JSON.stringify(cfg).includes("GEMINI_API_KEY")) {
    throw new Error("E_PREFLIGHT_SELFTEST weekly proxy config for " + model + " must not reference GEMINI_API_KEY");
  }
  const report = await (opts.selftest ?? runPreflightSelftest)();
  if (!report.ok) {
    const failed = report.checks.filter((c) => !c.ok).map((c) => c.id + ": " + c.detail);
    throw new Error("E_PREFLIGHT_SELFTEST " + (failed.join("; ") || "keyless planted-bug selftest failed"));
  }
  return report;
}

/** Backwards-compatible alias rewriting a prepared Sol run dir. */
export const solRun = (run: string, manifests = join(REPO, "quick/laneb", WEEKLY.armManifests)) => weeklyRun(run, "sol", manifests);

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length !== 7) prepErr("usage: prepare-run.ts <run dir> <job name> <models csv> <arms csv> <arm tar dir> <attempts> <concurrent>");
  const model = modelKeyOfId(args[2]!);
  await verifyWeeklyPreparePreflight(model);
  const { RUNTIME_STAGES: _stages, RUNTIME_STAGES_SHA256: _stagesSha, ...inherited } = process.env;
  const env = {
    ...inherited,
    ...(model === "opus" ? { RUNTIME_STAGES: OPUS_RUNTIME_STAGES.file, RUNTIME_STAGES_SHA256: OPUS_RUNTIME_STAGES.sha256 } : {}),
    ...(model === "sol"
      ? { TASK_SETUP: HOSTS.codex.taskSetup.file, TASK_SETUP_SHA256: HOSTS.codex.taskSetup.sha256 }
      : model === "astra"
        ? { TASK_SETUP: ASTRA_TASK_SETUP.file, TASK_SETUP_SHA256: ASTRA_TASK_SETUP.sha256 }
        : {}),
  } as Record<string, string>;
  const r = Bun.spawnSync([process.execPath, process.env.WEEKLY_LANEB_PREPARE ?? join(REPO, "quick/laneb/runner/prepare-run.ts"), ...args], { env, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
  weeklyRun(resolve(args[0]!), model);
  console.log(resolve(args[0]!) + ": the weekly " + model + " part on lanes/weekly-stable/proxy.ts and " + (isCodexModel(model) ? WEEKLY_CODEX_AGENT.name : WEEKLY_CLAUDE_AGENT.name));
}
