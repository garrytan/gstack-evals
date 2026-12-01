// Copyright (c) 2026 Garry Tan. MIT License.
// The weekly stable number's prepare step for Sol's parts (pre-run change 6), which L1's part machinery runs for each Sol part,
// relaunch and attempt 2 (plan.ts names it as a Sol item's prepareRun): B2's Codex prepare (lanes/test-first/prepare-run.ts)
// with the weekly arms in place of B2's.
// - Lane B's prepare-run.ts runs with the same arguments and env, plus part R's task setup (B1's lines plus Codex 0.170.0).
// - proxy.json becomes B2's (lanes/test-first/proxy.json: the OpenAI Responses route for gpt-6.2-sol), and the manifest records
//   its digest, the host and the Codex pins.
// - Each job.json agent becomes B2's Codex agent (laneb_b2_codex.py; no told skill, so Lane B's Codex agent's prompt). Claude
//   Code's own kwargs go; the session's Codex argv, resume argv and env are B2's codexSession: gpt-6.2-sol at effort low,
//   allow_login_shell off, and in the gstack arms only, the hook-trust bypass (--dangerously-bypass-hook-trust) and
//   GSTACK_SESSION_KIND=unattended. The gstack pin is the arm manifest's own sha, this week's.
//   bun lanes/weekly-stable/prepare-run.ts <run dir> <job name> <models csv> <arms csv> <arm tar dir> <attempts> <concurrent>
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGENT, codexSession } from "../test-first/prepare-run.ts";
import { CODEX_BIN, CODEX_HOME, HOSTS, QUESTION_REPLY, sha256 } from "../test-first/pins.ts";
import { armOfLabel, CODEX, MODELS, REPO, WEEKLY } from "./pins.ts";
import { SOL_PROXY } from "./plan.ts";

const DROP = ["max_output_tokens", "sdk_max_turns", "system_prompt", "gstack_hooks", "told_skill"];
const KEEP = ["skip_install", "arm", "arm_tar", "arm_sha256", "upstream_model", "session_cap_usd", "persona_path", "wrapper_path", "session_kind", "closing_line", "strip_snapshot", "repo_dir"];
const prepErr = (m: string): never => { throw new Error("E_WEEKLY_PREPARE " + m); };
type Manifest = { gstack?: { sha: string } | null; tree: { digest: string }; prompt_input?: { sha256: string } };

/** One Lane B agent entry as B2's Codex agent for a weekly Sol arm, with the arm manifest's records. */
export function codexAgent(agent: { name: string; import_path: string; kwargs: Record<string, unknown> }, manifest: Manifest) {
  const k = agent.kwargs, a = armOfLabel(String(k.arm ?? ""));
  if (!a || a.model !== "sol") prepErr("job.json names arm " + JSON.stringify(k.arm) + ", not one of the weekly Sol arms");
  const extra = Object.keys(k).filter((x) => !KEEP.includes(x) && !DROP.includes(x));
  if (extra.length) prepErr("the " + k.arm + " agent carries kwargs B2's Codex agent does not take: " + extra.join(", "));
  if (k.told_skill) prepErr(k.arm + " is told skill " + JSON.stringify(k.told_skill) + "; no weekly arm types a skill");
  const gstack = a!.arm !== "none";
  if (gstack && !manifest.gstack?.sha) prepErr(k.arm + "'s manifest pins no gstack sha");
  const s = codexSession(gstack);
  return {
    ...agent, name: AGENT.name, import_path: AGENT.import_path,
    kwargs: {
      ...Object.fromEntries(KEEP.filter((x) => x in k).map((x) => [x, k[x]])),
      codex_bin: CODEX_BIN, codex_argv: s.argv, codex_resume_argv: s.resume, codex_env: s.env, codex_home: CODEX_HOME, hook_trust: gstack,
      gstack_config: gstack ? "/root/gstack/bin/gstack-config" : "", gstack_pin: gstack ? manifest.gstack!.sha : "", arm_tree_sha256: manifest.tree.digest, prompt_input_sha256: manifest.prompt_input?.sha256 ?? "", question_reply: QUESTION_REPLY,
    },
  };
}

/** Rewrite a prepared Sol run dir: its proxy config, its agents and its manifest record. */
export function solRun(run: string, manifests = join(REPO, "quick/laneb", WEEKLY.armManifests)) {
  copyFileSync(SOL_PROXY, join(run, "proxy.json"));
  const job = JSON.parse(readFileSync(join(run, "job.json"), "utf8"));
  job.agents = job.agents.map((x: any) => codexAgent(x, JSON.parse(readFileSync(join(manifests, String(x.kwargs?.arm) + ".json"), "utf8"))));
  writeFileSync(join(run, "job.json"), JSON.stringify(job, null, 2) + "\n");
  const m = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
  m.proxy_config_sha256 = sha256(readFileSync(join(run, "proxy.json")));
  m.weekly_sol = { host: "codex", proxy_config: "lanes/test-first/proxy.json", task_setup_sha256: HOSTS.codex.taskSetup.sha256, agent: AGENT.import_path, codex: CODEX.version, codex_bin: CODEX_BIN, model: MODELS.sol.id, effort: MODELS.sol.effort, question_reply_sha256: sha256(QUESTION_REPLY) };
  writeFileSync(join(run, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length !== 7) prepErr("usage: prepare-run.ts <run dir> <job name> <models csv> <arms csv> <arm tar dir> <attempts> <concurrent>");
  if (args[2] !== MODELS.sol.id) prepErr("this prepare step runs Sol's parts only, not " + args[2]);
  const env = { ...process.env, TASK_SETUP: HOSTS.codex.taskSetup.file, TASK_SETUP_SHA256: HOSTS.codex.taskSetup.sha256 } as Record<string, string>;
  const r = Bun.spawnSync([process.execPath, process.env.WEEKLY_LANEB_PREPARE ?? join(REPO, "quick/laneb/runner/prepare-run.ts"), ...args], { env, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
  solRun(resolve(args[0]!));
  console.log(resolve(args[0]!) + ": the weekly Sol part on lanes/test-first/proxy.json and B2's Codex agent");
}
