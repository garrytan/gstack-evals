// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless end-to-end tests for weekly-stable re-aiming: switch-aware routing-hook smoke/pilot checks,
// unpinned eval-subject immunity (GSTACK_EVAL_SUBJECT=1, auto_escalate=off), Sol high effort,
// feature-flagged Gemini 4 Neon wing on OpenRouter (google/gemini-4-neon-20261118|google-vertex/global),
// and pluggable task_set v2 manifest loading and reporting.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { priceAt } from "../../src/runner/pricing/prices.ts";
import { toMicros, type Row } from "../../quick/laneb/runner/ledger.ts";
import { armSkillRoutingOf, codexTreeProblems, MARKERS, skillRoutingOf, treeProblems, treesOf, WEEKLY_SEED } from "../../lanes/weekly-stable/arms.ts";
import { contaminationGate, main, paidGate, stateOf, tableGate, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import { armOfLabel, labelOf, labelsOf, MODELS, modelOfItem, NEON_ENABLED, neonEnabled, NEON_PILOT, PART_CAPS, REPO, specOf, tarNameOf, WEEK_CAPS, WEEKLY_CLAUDE_AGENT, WEEKLY_CODEX_AGENT, weekModels, weekStop, wingPaid } from "../../lanes/weekly-stable/pins.ts";
import { approve, baseOf, capOf, concurrentOf, dirOf, guard, itemsOf, loadTaskSetFile, partItems, partNameOf, profileFor, projection, taskSetOf, WEEKLY_PREPARE, WEEKLY_PROXY_ROUTES, weekBase, weekPlan, weekSeed } from "../../lanes/weekly-stable/plan.ts";
import { claudeAgent, codexAgent, modelKeyOfId, weeklyCodexSession, weeklyRun } from "../../lanes/weekly-stable/prepare-run.ts";
import { weeklyProxyConfig } from "../../lanes/weekly-stable/proxy.ts";
import { buildWeeklyTable, claudeWeeklyRow, codexWeeklyRow, combinedVerdict, look, ofModel, pilotCheck, reading, resultsMarkdown, smokeCheck, weekRecord, wingOf, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";

const roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
const scratch = (prefix = "weekly-reaim-") => { const d = mkdtempSync(join(tmpdir(), prefix)); roots.push(d); return d; };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const TARS = { candidate: "tc", stable: "ts", none: "tn" };
const mkRow = (task: string, arm: "candidate" | "stable" | "none", o: Partial<WeeklyRow> = {}): WeeklyRow => ({
  schema: "b1-session/1", model: MODELS.opus.id, part: "smoke", arm, task, trial: task + "__" + arm + "__" + (o.wing ?? "opus"),
  outcome: "graded", reason: "graded", pass: true, reward: 1, allowance_stop: false, turn_cap: false,
  cost_usd: 0.3, tokens: 1000, steps_seen: null, skill_loads: 0, safety_stop: false, audit_hits: [], detect: null as never,
  wing: "opus", label: arm, responded: true, opened_at: "2026-12-04T22:10:00Z", tar_sha256: TARS[arm],
  listing: arm !== "none", listed: arm === "none" ? 0 : 40, hook_events: null, routed: null, skill_calls: [], skill_reads: 0, ...o,
});

describe("switch-aware routing-hook smoke and pilot checks", () => {
  const TASKS = ["org__repo-1", "org__repo-2", "org__repo-3"];

  test("when both built arms ship skill_routing off, zero hook events passes smoke and pilot with no false FLAG", () => {
    const rows = TASKS.flatMap((t) => [
      mkRow(t, "candidate", { hook_events: null, routed: null, listing: true }),
      mkRow(t, "stable", { hook_events: null, routed: null, listing: true }),
      mkRow(t, "none", { hook_events: null, routed: null, listing: false }),
    ]);
    const routing = { candidate: "off" as const, stable: "off" as const };
    expect(smokeCheck(rows, TARS, TASKS, "opus", routing)).toEqual({ rig: [], flag: null, detail: [] });
    expect(pilotCheck(rows, TARS, TASKS, "opus", routing).failed).toEqual([]);
  });

  test("when skill_routing is on (or omitted), zero hook events still fires the exposure FLAG and fails the pilot", () => {
    const rows = TASKS.flatMap((t) => [mkRow(t, "candidate", { hook_events: null, listing: true }), mkRow(t, "stable", { hook_events: 1, listing: true }), mkRow(t, "none", { hook_events: null, listing: false })]);
    const sOn = smokeCheck(rows, TARS, TASKS, "opus", { candidate: "on", stable: "on" });
    expect(sOn.rig).toEqual([]);
    expect(sOn.flag).toBe("exposure changed: gstack's routing hook logged no event in 3 of 3 smoke sessions");
    expect(pilotCheck(rows, TARS, TASKS, "opus", { candidate: "on", stable: "on" }).failed).toEqual(["candidate"]);
    expect(smokeCheck(rows, TARS, TASKS, "opus").flag).toBe(sOn.flag);
  });

  test("when skill_routing is off, unexpected hook events or a missing skill listing still fires a FLAG", () => {
    const unexpected = TASKS.map((t, i) => mkRow(t, "candidate", { hook_events: i === 0 ? 2 : null, listing: true }));
    const s1 = smokeCheck(unexpected, TARS, TASKS, "opus", { candidate: "off", stable: "off" });
    expect(s1.rig).toEqual([]);
    expect(s1.flag).toBe("exposure changed: gstack's routing hook logged events while skill_routing is off in 1 of 3 smoke sessions");

    const missingList = TASKS.map((t) => mkRow(t, "candidate", { hook_events: null, listing: false }));
    const s2 = smokeCheck(missingList, TARS, TASKS, "opus", { candidate: "off", stable: "off" });
    expect(s2.flag).toBe("exposure changed: gstack's skill listing did not reach the model in 3 of 3 smoke sessions");
  });

  test("a candidate that flips skill_routing relative to stable emits a transition FLAG", () => {
    const rows = TASKS.map((t) => mkRow(t, "candidate", { hook_events: null, listing: true }));
    const s = smokeCheck(rows, TARS, TASKS, "opus", { candidate: "off", stable: "on" });
    expect(s.rig).toEqual([]);
    expect(s.flag).toBe("exposure changed: candidate sets skill_routing off while stable sets it on");
  });

  test("armSkillRoutingOf and skillRoutingOf read Claude Code (Opus/Neon) and Codex (Sol) manifests", () => {
    const dir = scratch("weekly-manifests-");
    writeFileSync(join(dir, "candidate.json"), JSON.stringify({ gstack_config: { skill_routing: "off", telemetry: "off" } }));
    writeFileSync(join(dir, "stable.json"), JSON.stringify({ gstack_config: { skill_routing: "on", telemetry: "off" } }));
    writeFileSync(join(dir, "cx-candidate.json"), JSON.stringify({ switches: { skill_routing: "off", telemetry: "off" } }));
    writeFileSync(join(dir, "cx-stable.json"), JSON.stringify({ switches: { skill_routing: "off", telemetry: "off" } }));
    expect(skillRoutingOf("opus", dir)).toEqual({ candidate: "off", stable: "on" });
    expect(skillRoutingOf("neon", dir)).toEqual({ candidate: "off", stable: "on" });
    expect(skillRoutingOf("sol", dir)).toEqual({ candidate: "off", stable: "off" });
    expect(armSkillRoutingOf("opus", "candidate", scratch("empty-manifests-"))).toBeNull();
  });
});

describe("eval-subject immunity and unpinned weekly agents", () => {
  test("frozen quick/laneb/runner/agent/laneb_agent.py stays byte-identical to its pinned sha256", () => {
    const bytes = readFileSync(join(REPO, "quick/laneb/runner/agent/laneb_agent.py"));
    expect(sha256(bytes)).toBe("09cdba851d46a35bf8ade440003ccf79231753ed210e76c4d3c818b983f32a79");
  });

  test("laneb_weekly_immunity.py enforces GSTACK_EVAL_SUBJECT=1, strips GSTACK_AUTO_ESCALATE, and normalizes config.yaml in sh", () => {
    const home = scratch("weekly-imm-home-");
    mkdirSync(join(home, ".gstack"), { recursive: true });
    writeFileSync(join(home, ".gstack/config.yaml"), "update_check: false\nauto_escalate: on\ntelemetry: off\n");
    const fakeCfg = join(home, "gstack-config");
    writeFileSync(fakeCfg, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeCfg, 0o755);
    const py = [
      "import json, subprocess, sys",
      "sys.path.insert(0, " + JSON.stringify(join(REPO, "quick/laneb/runner/agent")) + ")",
      "import laneb_weekly_immunity as imm",
      "env = imm.enforce_eval_subject_env({'HOME': '/root', 'GSTACK_AUTO_ESCALATE': 'on'})",
      "assert env['GSTACK_EVAL_SUBJECT'] == '1' and 'GSTACK_AUTO_ESCALATE' not in env",
      "try:",
      "    imm.enforce_eval_subject_env({'GSTACK_EVAL_SUBJECT': '0'})",
      "    raise AssertionError('expected ValueError')",
      "except ValueError:",
      "    pass",
      "fwd = imm.weekly_claude_forwarded_env(('HOME', 'ANTHROPIC_API_KEY'), 'unattended')",
      "assert 'GSTACK_EVAL_SUBJECT' in fwd and 'GSTACK_SESSION_KIND' in fwd",
      "script = imm.weekly_claude_wrapper_script('cid123', fwd, '/testbed')",
      "assert '-e GSTACK_EVAL_SUBJECT' in script and 'env -u GSTACK_AUTO_ESCALATE claude' in script",
      "plain = imm.weekly_codex_plain_env({'OPENAI_API_KEY': '__SESSION_TOKEN__', 'GSTACK_AUTO_ESCALATE': 'on'}, '__SESSION_TOKEN__', '/root/.codex')",
      "assert plain['GSTACK_EVAL_SUBJECT'] == '1' and 'GSTACK_AUTO_ESCALATE' not in plain and 'OPENAI_API_KEY' not in plain",
      "cmd = imm.auto_escalate_off_script(" + JSON.stringify(fakeCfg) + ", " + JSON.stringify(home) + ")",
      "rc = subprocess.run(['/bin/sh', '-c', cmd], capture_output=True, text=True)",
      "assert rc.returncode == 0, rc.stderr",
      "print(json.dumps({'ok': True, 'none_is_gstack': imm.is_gstack_arm('neon-none'), 'cand_is_gstack': imm.is_gstack_arm('neon-candidate')}))",
    ].join("\n");
    const r = spawnSync("python3", ["-c", py], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual({ ok: true, none_is_gstack: false, cand_is_gstack: true });
    const yaml = readFileSync(join(home, ".gstack/config.yaml"), "utf8");
    expect(yaml).toContain("auto_escalate: off");
    expect(yaml).not.toContain("auto_escalate: on");
  });

  test("WEEKLY_SEED, build scripts, tree checks and weeklyRun enforce auto_escalate=off and unpinned agents", () => {
    expect(WEEKLY_SEED.auto_escalate).toBe("off");
    expect(readFileSync(join(REPO, "lanes/weekly-stable/build.sh"), "utf8")).toContain("auto_escalate=off");
    expect(readFileSync(join(REPO, "lanes/weekly-stable/build-codex.sh"), "utf8")).toContain("WEEKLY_SEED");
    expect(readFileSync(join(REPO, "lanes/weekly-stable/codex.Dockerfile"), "utf8")).toContain("auto_escalate");

    const tree = scratch("weekly-auto-esc-");
    const g = join(tree, ".claude/skills/gstack");
    mkdirSync(g, { recursive: true }); mkdirSync(join(tree, ".gstack"), { recursive: true }); mkdirSync(join(tree, ".claude"), { recursive: true });
    const git = (...a: string[]) => spawnSync("git", ["-C", g, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).stdout.trim();
    git("init", "-q"); writeFileSync(join(g, "VERSION"), "1.0.0\n"); git("add", "."); git("commit", "-qm", "one");
    const sha = git("rev-parse", "HEAD");
    writeFileSync(join(tree, ".claude/settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: "/root/.claude/skills/gstack/hosts/claude/hooks/skill-route-hook" }] }] } }));
    for (const m of MARKERS) writeFileSync(join(tree, ".gstack", m), "");
    writeFileSync(join(tree, ".gstack/config.yaml"), "update_check: false\nrouting_declined: true\nauto_escalate: off\n");
    expect(treeProblems(tree, sha, { telemetry: "off", auto_escalate: "off" })).toEqual([]);
    expect(treeProblems(tree, sha, { telemetry: "off", auto_escalate: "on" })).toEqual(['gstack-config reads auto_escalate "on", not off']);
    writeFileSync(join(tree, ".gstack/config.yaml"), "update_check: false\nrouting_declined: true\n");
    expect(treeProblems(tree, sha, { telemetry: "off" })).toEqual([".gstack/config.yaml does not set auto_escalate: off"]);

    const cx = scratch("weekly-cx-auto-esc-"), cg = join(cx, "gstack");
    mkdirSync(cg, { recursive: true }); mkdirSync(join(cx, ".codex/skills/gstack"), { recursive: true }); mkdirSync(join(cx, ".gstack"), { recursive: true });
    const cgit = (...a: string[]) => spawnSync("git", ["-C", cg, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).stdout.trim();
    cgit("init", "-q"); writeFileSync(join(cg, "README.md"), "g\n"); cgit("add", "."); cgit("commit", "-qm", "one");
    const csha = cgit("rev-parse", "HEAD");
    writeFileSync(join(cx, ".codex/skills/gstack/SKILL.md"), "x"); writeFileSync(join(cx, ".codex/hooks.json"), '{"gstack":1}');
    for (const m of MARKERS) writeFileSync(join(cx, ".gstack", m), "");
    writeFileSync(join(cx, ".gstack/config.yaml"), "update_check: false\nrouting_declined: true\nauto_escalate: off\n");
    expect(codexTreeProblems(cx, csha, { telemetry: "off", auto_escalate: "off" }, ["gstack"])).toEqual([]);
    expect(codexTreeProblems(cx, csha, { telemetry: "off", auto_escalate: "on" }, ["gstack"])).toEqual(['gstack-config reads auto_escalate "on", not off']);

    // Verify laneb_weekly.py compiles cleanly and overrides _inject_arm (not _extract_arm) on both agent classes
    const pyAst = [
      "import ast, json, pathlib",
      "src = pathlib.Path(" + JSON.stringify(join(REPO, "quick/laneb/runner/agent/laneb_weekly.py")) + ").read_text()",
      "tree = ast.parse(src)",
      "classes = {n.name: [f.name for f in n.body if isinstance(f, (ast.FunctionDef, ast.AsyncFunctionDef))] for n in tree.body if isinstance(n, ast.ClassDef)}",
      "print(json.dumps(classes))",
    ].join("\n");
    const astRes = spawnSync("python3", ["-c", pyAst], { encoding: "utf8" });
    expect(astRes.status).toBe(0);
    const cls = JSON.parse(astRes.stdout.trim());
    expect(cls.LanebWeeklyClaudeAgent).toEqual(expect.arrayContaining(["name", "_inject_arm", "run"]));
    expect(cls.LanebWeeklyClaudeAgent).not.toContain("_extract_arm");
    expect(cls.LanebWeeklyCodexAgent).toEqual(expect.arrayContaining(["name", "_inject_arm", "_init_record", "_codex_exec", "_run_codex"]));
    expect(cls.LanebWeeklyCodexAgent).not.toContain("_extract_arm");
  });

  test("weeklyRun rewrites Opus, Sol and Neon runs to unpinned agents with wing-scoped dynamic proxy.json", () => {
    const manifests = scratch("weekly-run-manifests-");
    writeFileSync(join(manifests, "cx-candidate.json"), JSON.stringify({ gstack: { sha: "a".repeat(40) }, tree: { digest: "d1" }, prompt_input: { sha256: "p1" } }));
    writeFileSync(join(manifests, "cx-none.json"), JSON.stringify({ gstack: null, tree: { digest: "d0" } }));

    for (const model of ["opus", "sol", "neon"] as const) {
      const run = scratch("weekly-run-" + model + "-");
      const arms = model === "sol" ? ["cx-candidate", "cx-none"] : model === "neon" ? ["neon-candidate", "neon-none"] : ["candidate", "none"];
      writeFileSync(join(run, "job.json"), JSON.stringify({
        agents: arms.map((arm) => ({ name: "laneb-claude-code", import_path: "laneb_hooks:LanebHooksAgent", kwargs: { arm, upstream_model: MODELS[model].id, max_output_tokens: 32000 } })),
      }));
      writeFileSync(join(run, "manifest.json"), JSON.stringify({}));
      weeklyRun(run, model, manifests);
      const proxy = JSON.parse(readFileSync(join(run, "proxy.json"), "utf8"));
      const job = JSON.parse(readFileSync(join(run, "job.json"), "utf8"));
      const manifest = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
      expect(Object.keys(proxy.routes)).toEqual([MODELS[model].route]);
      expect(Object.keys(proxy.models)).toEqual([MODELS[model].id]);
      expect(manifest.weekly.eval_subject_immunity).toBe(true);
      expect(manifest.weekly.auto_escalate).toBe("off");
      if (model === "sol") {
        expect(job.agents.every((a: any) => a.name === WEEKLY_CODEX_AGENT.name && a.import_path === WEEKLY_CODEX_AGENT.import_path)).toBe(true);
        expect(job.agents[0].kwargs.codex_argv).toContain('model_reasoning_effort="high"');
        expect(job.agents[0].kwargs.codex_env.GSTACK_EVAL_SUBJECT).toBe("1");
        expect(manifest.weekly_sol.effort).toBe("high");
      } else {
        expect(job.agents.every((a: any) => a.name === WEEKLY_CLAUDE_AGENT.name && a.import_path === WEEKLY_CLAUDE_AGENT.import_path)).toBe(true);
        expect(JSON.stringify(proxy)).not.toContain("OPENAI_API_KEY");
      }
      if (model === "neon") {
        expect(proxy.models[MODELS.neon.id].body_overrides.provider).toEqual({
          only: ["google-vertex/global"], allow_fallbacks: false, zdr: true, data_collection: "deny",
          max_price: { prompt: 3, completion: 15, request: 0, image: 0.000003 },
        });
        expect(manifest.weekly_neon.provider).toBe("google-vertex/global");
      }
    }
    expect(modelKeyOfId(MODELS.neon.id)).toBe("neon");
    expect(() => claudeAgent({ name: "x", import_path: "y", kwargs: { arm: "cx-candidate" } }, "neon")).toThrow(/E_WEEKLY_PREPARE/);
  });
});

describe("Sol effort high and Gemini 4 Neon wing on OpenRouter", () => {
  test("Sol effort is high in pins, cells, codexSession, codexWeeklyRow validation, and weekly.json", () => {
    expect(MODELS.sol.effort).toBe("high");
    const cells = JSON.parse(readFileSync(join(REPO, "quick/laneb/config/cells.weekly-sol.json"), "utf8"));
    expect(cells.effort).toBe("high");
    const s = weeklyCodexSession(true);
    expect(s.argv).toContain('model_reasoning_effort="high"');
    expect(s.env.GSTACK_EVAL_SUBJECT).toBe("1");

    // Verify codexWeeklyRow rejects low-effort rollouts under default high expectation and accepts with expectedEffort="low"
    const fx = join(import.meta.dir, "../scoring/fixtures/codex/sub");
    const dir = scratch("weekly-sol-low-check-"), ev = join(dir, "evaluator"), dst = join(ev, "codex-sessions/2026/11/21");
    mkdirSync(join(dir, "artifacts/logs/artifacts"), { recursive: true }); mkdirSync(dst, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: WEEKLY_CODEX_AGENT.name, kwargs: { arm: "cx-candidate", upstream_model: MODELS.sol.id } }, task: { path: "tasks/org__repo-1" } }));
    writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: "t_low", verifier_result: { rewards: { reward: 1 } } }));
    writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { ok_responses: 1, usage: { input_tokens: 10, output_tokens: 5 } } }));
    writeFileSync(join(dir, "artifacts/logs/artifacts/model.patch"), readFileSync(join(fx, "final.patch"), "utf8"));
    for (const f of readdirSync(join(fx, "codex-sessions/2026/11/21"))) writeFileSync(join(dst, f), readFileSync(join(fx, "codex-sessions/2026/11/21", f), "utf8"));
    writeFileSync(join(ev, "codex-agent-events.jsonl"), JSON.stringify({ t: 1, event: "arm", arm: "cx-candidate", tar_sha256: "tc" }) + "\n");
    const lowRejected = codexWeeklyRow(dir, { part: "sol-s390-1", sessions: new Map(), home: "/root", metered: new Map([["t_low", new Set(["low"])]]) })!;
    expect(lowRejected.outcome).toBe("infra");
    expect(lowRejected.reason).toContain("not high");
    const lowOverride = codexWeeklyRow(dir, { part: "sol-s390-1", sessions: new Map(), home: "/root", metered: new Map([["t_low", new Set(["low"])]]), expectedEffort: "low" })!;
    expect(lowOverride.outcome).toBe("graded");
  });

  test("Neon wing is feature-flagged off by default, routes via OpenRouter google-vertex/global ZDR, and shares Claude Code tars", () => {
    expect(NEON_ENABLED).toBe(false);
    expect(neonEnabled({})).toBe(false);
    expect(neonEnabled({ NEON_ENABLED: "true" })).toBe(true);
    expect(neonEnabled({ NEON_ENABLED: "1" })).toBe(true);
    expect(neonEnabled({ NEON_ENABLED: "false" })).toBe(false);
    expect(weekModels(true, false)).toEqual(["opus", "sol"]);
    expect(weekModels(true, true)).toEqual(["opus", "sol", "neon"]);

    const price = priceAt("openrouter:google/gemini-4-neon-20261118", "2026-12-04T00:00:00Z");
    expect(price).toEqual({ input: 3, output: 15, cache_read: 0.15, cache_write: 0.0834, providers: ["google-vertex/global"], zdr: true, image: 0.000003 });
    const neonCells = JSON.parse(readFileSync(join(REPO, "quick/laneb/config/cells.weekly-neon.json"), "utf8"));
    expect(neonCells.models[0]).toEqual({ id: "google/gemini-4-neon-20261118", harbor_model: "anthropic/google/gemini-4-neon-20261118", session_cap_usd: MODELS.neon.allowanceUsd });
    expect(JSON.stringify(neonCells)).not.toContain("GEMINI_API_KEY");
    expect(JSON.stringify(weeklyProxyConfig("neon"))).not.toContain("GEMINI_API_KEY");

    const base = weekBase("2026-12-11"), neonItems = itemsOf(base, "neon");
    expect(neonItems).toEqual(["ws-2026-12-11-neon-1", "ws-2026-12-11-neon-2", "ws-2026-12-11-neon-3"]);
    expect(neonItems.map(modelOfItem)).toEqual(["neon", "neon", "neon"]);
    expect(modelOfItem(NEON_PILOT.item)).toBe("neon");
    expect(neonItems.map(dirOf)).toEqual(["n1", "n2", "n3"]);
    expect(neonItems.map(baseOf)).toEqual([base, base, base]);
    expect(neonItems.map(capOf)).toEqual([...PART_CAPS.neon]);
    expect([wingPaid("neon"), weekStop(["opus", "sol", "neon"])]).toEqual([480, 1396]);
    expect(PART_CAPS.neon.reduce((x, y) => x + y, 0)).toBe(WEEK_CAPS.neon.model + WEEK_CAPS.neon.ubicloud);
    expect([concurrentOf(neonItems[0]!), concurrentOf(NEON_PILOT.item)]).toEqual([8, 2]);
    expect(labelsOf("neon")).toEqual(["neon-candidate", "neon-stable", "neon-none"]);
    expect(armOfLabel("neon-candidate")).toEqual({ model: "neon", arm: "candidate" });
    expect(tarNameOf("neon", "candidate")).toBe("candidate");
    expect(specOf("neon", "candidate")).toContain("neon-candidate:tar=candidate:");
    expect(partNameOf("neon", "smoke")).toBe("neon-smoke");
    expect(treesOf("/arms", "neon").map((t) => t.label)).toEqual(["candidate", "stable"]);

    const p = profileFor(neonItems[0]!, null);
    expect([p.tars, p.concurrent, p.prepareRun, p.proxyConfig]).toEqual([["candidate", "stable", "none"], 8, WEEKLY_PREPARE, WEEKLY_PROXY_ROUTES]);
  });

  test("claudeWeeklyRow grades laneb-weekly-claude Neon trials and weekRecord aggregates 3 models with effort and route metadata", () => {
    const dir = scratch("weekly-neon-trial-"), ev = join(dir, "evaluator");
    mkdirSync(join(dir, "artifacts/logs/artifacts"), { recursive: true }); mkdirSync(ev, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: WEEKLY_CLAUDE_AGENT.name, kwargs: { arm: "neon-candidate", upstream_model: MODELS.neon.id } }, task: { path: "tasks/org__repo-7" } }));
    writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: "t_neon_1", verifier_result: { rewards: { reward: 1 } } }));
    writeFileSync(join(ev, "sdk-messages.jsonl"), JSON.stringify({ type: "SystemMessage", init: { skills: ["gstack", "ship"] } }) + "\n" + JSON.stringify({ type: "AssistantMessage", content: [{ type: "text", text: "done" }] }) + "\n");
    writeFileSync(join(ev, "usersim-events.jsonl"), JSON.stringify({ event: "arm", tar_sha256: "tc" }) + "\n");
    writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { usage: { input_tokens: 100, output_tokens: 50 } } }));
    const row = claudeWeeklyRow(dir, { part: "neon-smoke", sessions: new Map([["t_neon_1", [{ ok_responses: 1, spent_micros: 250000, opened_at: "2026-12-11T22:05:00Z" }]]]), home: "/root" })!;
    expect([row.wing, row.label, row.arm, row.model, row.outcome, row.pass, row.listing, row.hook_events, row.tar_sha256]).toEqual(["neon", "neon-candidate", "candidate", MODELS.neon.id, "graded", true, true, null, "tc"]);
    expect(wingOf({ model: MODELS.neon.id })).toBe("neon");

    // 3-model weekRecord with Opus NO_CHANGE, Sol (effort high) NO_CHANGE, Neon GAIN
    const tasks = Array.from({ length: 20 }, (_, i) => "org__repo-" + (i + 1));
    const mkWingRows = (wing: "opus" | "sol" | "neon", candPass: boolean) => tasks.flatMap((t) => [
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "candidate", { wing, model: MODELS[wing].id, label: labelOf(wing, "candidate"), trial: t + "_c" + k + "_" + wing, pass: candPass, reward: candPass ? 1 : 0 })),
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "stable", { wing, model: MODELS[wing].id, label: labelOf(wing, "stable"), trial: t + "_s" + k + "_" + wing, pass: false, reward: 0 })),
      mkRow(t, "none", { wing, model: MODELS[wing].id, label: labelOf(wing, "none"), trial: t + "_n_" + wing, pass: false, reward: 0 }),
    ]);
    const allRows = [...mkWingRows("opus", false), ...mkWingRows("sol", false), ...mkWingRows("neon", true)];
    const ts = { record: "v2", area: "multilang-bugfix", lookTasks: 10, maxDropped: 2, maxUngraded: { candidate: 6, stable: 6, none: 2 } };
    const rOpus = reading({ rows: allRows, run: tasks, dropped: [], seed: 1, model: "opus", taskSet: ts, incomplete: [], flags: [], stoppedAt: null });
    const rSol = reading({ rows: allRows, run: tasks, dropped: [], seed: 1, model: "sol", taskSet: ts, incomplete: [], flags: [], stoppedAt: null });
    const rNeon = reading({ rows: allRows, run: tasks, dropped: [], seed: 1, model: "neon", taskSet: ts, incomplete: [], flags: [], stoppedAt: null });
    const rec = weekRecord([{ model: "opus", r: rOpus }, { model: "sol", r: rSol }, { model: "neon", r: rNeon }], {
      week: "2026-W50", candidate: "c".repeat(40), stable: { tag: "v1.108.0.0", sha: "s".repeat(40) },
      window: { start: "2026-12-11T22:00:00Z", end: "2026-12-12T04:00:00Z" }, results_check: "pass", results: "https://example.invalid", run: "https://example.invalid", task_set: "v2", area: "multilang-bugfix",
    });
    expect(rec.verdict).toBe("GAIN");
    expect(rec.task_set).toBe("v2");
    expect(Object.keys(rec.models).sort()).toEqual([MODELS.opus.id, MODELS.neon.id, MODELS.sol.id].sort());
    expect((rec.models[MODELS.sol.id] as any).effort).toBe("high");
    expect((rec.model_verdicts[MODELS.sol.id] as any).effort).toBe("high");
    expect((rec.models[MODELS.neon.id] as any).route).toBe("openrouter");
    expect((rec.models[MODELS.neon.id] as any).provider).toBe("google-vertex/global");
    expect(combinedVerdict(["NO_CHANGE", "GAIN", "INCOMPLETE"])).toBe("GAIN");
    expect(combinedVerdict(["GAIN", "HOLD", "NO_CHANGE"])).toBe("HOLD");
    const md = resultsMarkdown(allRows, tasks, "2026-W50", ["opus", "sol", "neon"]);
    expect(md).toContain(MODELS.neon.id + "#candidate");
    expect(md).toContain(MODELS.sol.id + "#candidate");
  });

  test("3-model contaminationGate, paidGate, tableGate, and guard share Claude Code trees across Opus and Neon", () => {
    const ok = { rig: [], flag: null, detail: [] };
    const w: WeekFile = {
      date: "2026-12-11", base: "ws-2026-12-11", seed: 1, candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1",
      start: "2026-12-11T22:00:00Z", decision: { kind: "run" } as WeekFile["decision"], held: null,
      dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
      smoke: ok, arms: { pass: true, tars: TARS }, look: null, models: ["opus", "sol", "neon"],
      sol: { smoke: ok, arms: { pass: true, tars: TARS }, look: null },
      neon: { smoke: ok, arms: { pass: true, tars: TARS }, look: null },
    };
    expect(contaminationGate(w, ["opus", "sol", "neon"])).toEqual([]);
    expect(paidGate(w, "launch", "n2", "neon-s390-2", "neon")).toEqual([]);
    expect(paidGate({ ...w, neon: { smoke: null, arms: null, look: null } }, "launch", "n2", "neon-s390-2", "neon")).toEqual([
      "the arms check has not passed for this week; run weekly arms check --model neon",
      "the smoke has not been read; run weekly smoke --model neon first",
    ]);
    const neonRow = mkRow("org__repo-1", "candidate", { wing: "neon", model: MODELS.neon.id, label: "neon-candidate" });
    expect(tableGate(w, [neonRow])).toEqual([]);
    expect(tableGate({ ...w, neon: { smoke: null, arms: null, look: null } }, [neonRow])).toEqual(["the table holds Neon sessions but Neon's arms check has not passed for this week"]);
    expect(stateOf(w, "neon").arms?.pass).toBe(true);

    // 3-model launch guard against $1,396 week stop
    const base = "ws-2026-12-11", allItems = partItems(base, ["opus", "sol", "neon"]);
    expect(allItems).toHaveLength(9);
    const run = Array.from({ length: 130 }, (_, i) => "org__repo-" + (i + 1)), pilot = ["org__pilot-1", "org__pilot-2", "org__pilot-3"];
    const plans = Object.fromEntries(allItems.map((i) => [i, { parts: weekPlan(i, run, pilot, [], 1), finished: [] as string[] }]));
    const approval = (item: string, usd: number): Row => ({ ts: "t", item, kind: "approval", id: "approval", usd_micros: toMicros(usd) } as Row);
    const ledgers = Object.fromEntries(allItems.map((i) => [i, [approval(i, capOf(i))]]));
    const gOk = guard(allItems[6]!, ledgers, plans, 40, undefined, ["opus", "sol", "neon"]);
    expect(gOk.ok).toBe(true);
    expect(gOk.lines[0]).toContain("of $1396");
    const gOver = guard(allItems[6]!, ledgers, plans, 600, undefined, ["opus", "sol", "neon"]);
    expect(gOver.ok).toBe(false);
    expect(gOver.why[0]).toMatch(/\$1396 week stop/);
    const ledgerPath = join(scratch("weekly-neon-approve-"), "neon.jsonl");
    approve(ledgerPath, NEON_PILOT.item, 20, "captain");
    expect(readFileSync(ledgerPath, "utf8")).toContain("OpenRouter google-vertex/global");
  });
});

describe("pluggable task_set v2 support", () => {
  const v2Manifest = (overrides: Record<string, unknown> = {}) => {
    const run = Array.from({ length: 12 }, (_, i) => (i < 6 ? "golang__go-" : "microsoft__ts-") + (i + 1));
    const pilot = ["rust-lang__rust-1", "nodejs__node-2", "dotnet__runtime-3"];
    const strata = Object.fromEntries(run.map((t, i) => [t, i < 6 ? "go" : "ts"]));
    return { schema: 1, id: "v2", record: "v2", harness_task_set: "swerebench-multilang", area: "multilang-bugfix", run, pilot, strata, look_tasks: 6, parts: 3, ...overrides };
  };

  test("loadTaskSetFile validates v2 manifests and rejects malformed inputs with E_WEEKLY_PIN", () => {
    const d = scratch("weekly-v2-");
    const f = join(d, "v2.json");
    writeFileSync(f, JSON.stringify(v2Manifest()));
    const spec = loadTaskSetFile(f);
    expect([spec.id, spec.record, spec.harnessTaskSet, spec.area, spec.run.length, spec.pilot.length, spec.lookTasks]).toEqual(["v2", "v2", "swerebench-multilang", "multilang-bugfix", 12, 3, 6]);
    expect(spec.sha256).toHaveLength(64);

    const bad = (name: string, obj: unknown) => { const p = join(d, name + ".json"); writeFileSync(p, JSON.stringify(obj)); return () => loadTaskSetFile(p); };
    expect(bad("schema", v2Manifest({ schema: 2 }))).toThrow(/E_WEEKLY_PIN/);
    expect(bad("dup", v2Manifest({ run: ["a__b-1", "a__b-1"] }))).toThrow(/duplicate/);
    expect(bad("badid", v2Manifest({ run: ["not-owner-repo"] }))).toThrow(/owner__repo-N/);
    expect(bad("overlap", v2Manifest({ pilot: ["golang__go-1"] }))).toThrow(/pilot task appears in run/);
    expect(bad("stratum", v2Manifest({ strata: { "unknown__task-9": "go" } }))).toThrow(/not in run/);
    expect(() => taskSetOf({ task_set: "v2", task_set_file: null })).toThrow(/E_WEEKLY_PIN/);
    expect(() => taskSetOf({ task_set: "v2", task_set_file: f, task_set_sha256: "0".repeat(64) })).toThrow(/does not match/);
  });

  test("profileFor, reading, weekRecord, and CLI report work end-to-end on a v2 manifest with strata", async () => {
    const d = scratch("weekly-v2-e2e-"), manifestPath = join(d, "v2.json");
    const m = v2Manifest();
    writeFileSync(manifestPath, JSON.stringify(m));
    const spec = loadTaskSetFile(manifestPath);
    const w: WeekFile = {
      date: "2026-12-11", base: "ws-2026-12-11", seed: weekSeed("2026-12-11"), candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.108.0.0",
      start: "2026-12-11T22:00:00Z", decision: { kind: "run", stable: { tag: "v1.108.0.0", sha: "s".repeat(40) } } as WeekFile["decision"], held: null,
      dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS, skill_routing: { candidate: "off", stable: "off" } },
      look: { stop: null, at: "2026-12-12T00:00:00Z" }, models: ["opus"],
      task_set: "v2", task_set_file: manifestPath, task_set_sha256: spec.sha256,
    };
    const prof = profileFor("ws-2026-12-11-1", w);
    expect(String(prof.items["ws-2026-12-11-1"]!.taskSet)).toBe("swerebench-multilang");
    const inputs: Record<string, string> = {};
    const parts = prof.parts("ws-2026-12-11-1", () => "", inputs);
    expect(inputs["week:task_set"]).toBe("v2");
    expect(inputs["week:task_set_sha256"]).toBe(spec.sha256!);
    expect(parts.map((p) => p.name)).toEqual(["smoke", "s390-1"]);

    // Go stratum regresses (candidate fails all, stable passes all), TS stratum ties
    const rows = m.run.flatMap((t, idx) => [
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "candidate", { trial: t + "_c" + k, pass: idx >= 6, reward: idx >= 6 ? 1 : 0 })),
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "stable", { trial: t + "_s" + k, pass: true, reward: 1 })),
      mkRow(t, "none", { trial: t + "_n", pass: true, reward: 1 }),
    ]);
    const l = look(rows, spec.run, [], "opus", spec.lookTasks);
    expect([l.ready, l.tasks.length, l.stop]).toEqual([true, 6, "HOLD"]);

    const r = reading({ rows, run: spec.run, dropped: [], seed: w.seed, model: "opus", taskSet: spec, incomplete: [], flags: [], stoppedAt: null });
    expect(r.verdict).toBe("HOLD");
    expect(r.strata.map((s) => s.name)).toEqual(["go", "ts"]);
    expect(r.flags.some((f) => f.startsWith("area go:"))).toBe(true);
    expect(r.flags.some((f) => f.startsWith("area multilang-bugfix:"))).toBe(true);

    // End-to-end CLI plan and report on v2 work dir
    writeFileSync(join(d, "week.json"), JSON.stringify(w));
    expect(await main(["plan", d])).toBe(0);
    const tablePath = join(d, "table.jsonl"), outDir = join(d, "out");
    writeFileSync(tablePath, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
    expect(await main(["report", tablePath, d, "--out", outDir])).toBe(0);
    const written = JSON.parse(readFileSync(join(outDir, "weekly.json"), "utf8"));
    expect(written.task_set).toBe("v2");
    expect(written.verdict).toBe("INCOMPLETE"); // no gstack-clone results_check in scratch dir
    const recV2 = weekRecord([{ model: "opus", r }], {
      week: "2026-W50", candidate: w.candidate, stable: { tag: w.stable_tag, sha: w.stable },
      window: { start: w.start, end: "2026-12-12T04:00:00Z" }, results_check: "pass", results: "https://example.invalid", run: "https://example.invalid",
      task_set: spec.record, area: spec.area,
    });
    expect(recV2.task_set).toBe("v2");
    expect(recV2.areas.map((a) => a.name)).toEqual(["multilang-bugfix", "go", "ts"]);
  });
});
