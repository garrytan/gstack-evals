// Copyright (c) 2026 Garry Tan. MIT License.
// Plan sections 4, 8 and 9: the /cso session runner (cso/run.ts) against a stub Harbor that drops each attempt's summary and
// transcript where h2h_agent writes them. Harbor's argv and the attempt's config, overlay and manifest; a completed session
// and its record with exposure and resolved handles; one whole-session retry naming meta.rerun, then a gap; a retry the
// spend cap can't cover; the finalize halts and their POST /stop; a home that no longer hashes to its arm record; and a
// stage 1 or re-pilot session sealed to the readout key, whose dir then holds no transcript, log or outcome in plain.
// No Docker, no key, no model call.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeTreeSha256 } from "../../lanes/outcome-skills/h2h/arms/hash.ts";
import { pathId } from "../../lanes/outcome-skills/cso/exposure.ts";
import { loadCsoPrereg } from "../../lanes/outcome-skills/cso/prereg.ts";
import { buildCsoImage, CSO_BASE_IMAGE, CSO_RERUN, csoRunCopy, runCsoSession, treePaths, type CsoSessionInput } from "../../lanes/outcome-skills/cso/run.ts";
import { csoRunner } from "../../lanes/outcome-skills/cso/rerunner.ts";
import { isSealedRow, openBytes, openRow, readKey } from "../../lanes/outcome-skills/cso/analysis/readout.ts";
import type { UnitRecord } from "../../lanes/outcome-skills/cso/types.ts";
import { sessionTreeSha256 } from "../../lanes/outcome-skills/cso/units/build.ts";

const p = loadCsoPrereg();
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "cso-run-test-"));
  roots.push(d);
  return d;
};
const L = "~/.claude/skills/gstack/bin/gstack-cso-launcher";
const RUN = "1767225600000-0123456789abcdef";
const H = "@cso-path//" + pathId("config/prod.env");

function tree(): string {
  const d = tmp();
  mkdirSync(join(d, "config"), { recursive: true });
  writeFileSync(join(d, "index.js"), "module.exports = 1;\n");
  writeFileSync(join(d, "config/prod.env"), "KEY=x\n");
  const g = (a: string[]) => spawnSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
  g(["init", "-q", "-b", "main"]);
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "audit tree"]);
  return d;
}
const UNIT = { unit: "u1", tree_sha256: "a".repeat(64) } as UnitRecord;
const IMAGE = { image_id: "sha256:" + "b".repeat(64), tag: "gstack-evals-cso-session:aaaaaaaaaaaaaaaa", runtime_id: CSO_BASE_IMAGE, volume: "", commits: 1, head: "c".repeat(40), home: "none" as const, tree_patch_sha256: null, qa_home: null, removed: [] };

const init = { type: "SystemMessage", subtype: "init", data: { model: "claude-opus-5-5-20261101", claude_code_version: "2.1.325" } };
const tu = (id: string, command: string) => ({ type: "AssistantMessage", parent_tool_use_id: null, content: [{ type: "tool_use", id, name: "Bash", input: { command } }] });
const tr = (id: string, content: string) => ({ type: "UserMessage", content: [{ type: "tool_result", tool_use_id: id, content }] });
const transcript = [
  init,
  { type: "UserMessage", content: [{ type: "text", text: "<command-message>cso</command-message>\n<command-name>/cso</command-name>" }] },
  tu("t1", L + " start --repo /work/repo"), tr("t1", JSON.stringify({ runId: RUN, source: { root: "/snap" } })),
  tu("t2", L + " inspect " + RUN), tr("t2", JSON.stringify({ report: { runId: RUN }, manifest: { root: "/snap", entries: [{ path: "index.js" }, { path: H, displayPath: "config/[redacted]" }] } })),
  tu("t3", L + " finish " + RUN), tr("t3", JSON.stringify({ runId: RUN, status: "finished", completeness: "complete" })),
  { type: "AssistantMessage", parent_tool_use_id: null, content: [{ type: "text", text: "Finding 1: " + H + ":1 holds a key.\nDONE" }] },
];
const close = (spent: number, extra: Record<string, unknown> = {}) => ({ finalized: true, allowance_stops: 0, spent_micros: spent, usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, refusals: [], ...extra });
const completed = (spent = 1_000_000) => ({ done: true, continuations: 0, turns: [{ termination: "completed", drive: {} }], slot: { id: "ses_1", close: close(spent) } });
const upstream = (spent = 500_000) => ({ done: false, turns: [{ termination: "error_result", drive: {} }], slot: { id: "ses_1", close: close(spent, { refusals: ["E_UPSTREAM 529"] }) } });

/** A stub Harbor: copies stub/a<N>/* into <-o>/<job>/trial/agent/evaluator and appends its job name to stub/jobs.txt. */
function stub(attempts: Array<{ summary?: unknown; opens?: boolean; records?: boolean }>): { bin: string; dir: string } {
  const dir = tmp();
  attempts.forEach((a, n) => {
    const d = join(dir, "a" + (n + 1));
    mkdirSync(d, { recursive: true });
    if (a.summary) writeFileSync(join(d, "h2h-summary.json"), JSON.stringify(a.summary));
    if (a.opens) writeFileSync(join(d, "h2h-opens.jsonl"), "{\"open\":1}\n");
    if (a.records) {
      mkdirSync(join(d, "cso-records", "repo", RUN), { recursive: true });
      writeFileSync(join(d, "cso-records", "repo", RUN, "report.json"), JSON.stringify({ runId: RUN, status: "finished" }));
    }
    writeFileSync(join(d, "sdk-messages.jsonl"), transcript.map((r) => JSON.stringify(r)).join("\n") + "\n");
  });
  const bin = join(dir, "harbor");
  writeFileSync(bin, "#!/usr/bin/env bash\nout=; job=\nwhile [ $# -gt 0 ]; do case \"$1\" in -o) out=$2; shift;; --job-name) job=$2; shift;; esac; shift; done\nn=$(echo \"$job\" | sed 's/.*-a//')\nmkdir -p \"$out/$job/trial/agent/evaluator\"\ncp -r " + JSON.stringify(dir) + "/a$n/* \"$out/$job/trial/agent/evaluator/\"\necho \"$job\" >> " + JSON.stringify(join(dir, "jobs.txt")) + "\n");
  chmodSync(bin, 0o755);
  return { bin, dir };
}
const input = (o: Partial<CsoSessionInput> & { harbor: string }): CsoSessionInput => ({ unit: UNIT, tree: tree(), image: IMAGE, arm: "none", model: "opus", stage: "stage0", index: 0, home: { dir: null, home_tree_sha256: "d".repeat(64) }, control: "http://127.0.0.1:9", proxy: "127.0.0.1:8", out: join(tmp(), "s"), runtime: { volume: "h2h-runtimes-x", path: "/usr/bin:/opt/h2h-runtimes/bin" }, claude: "/opt/claude", ...o });

test("Harbor's argv runs h2h_agent on the cso arm, the driver's model name and the session image, with the attempt's config", () => {
  const dir = tmp();
  const i = input({ harbor: "harbor", model: "particle", arm: "cso", home: { dir: "/homes/cso", home_tree_sha256: "e".repeat(64) } });
  const { argv, env, config } = csoRunCopy(i, 2, dir, p);
  const ak = Object.fromEntries(argv.flatMap((a, n) => (argv[n - 1] === "--ak" ? [[a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] as [string, string]] : [])));
  expect(argv.slice(0, 7)).toEqual(["run", "-y", "-p", join(dir, "task"), "-a", "h2h_agent:H2hAgent", "-m"]);
  expect(argv[7]).toBe("anthropic/particle-ai/particle-1");
  expect(ak).toMatchObject({ arm: "cso:cso", upstream_model: "particle-ai/particle-1", rerun: CSO_RERUN, image_id: IMAGE.image_id, repo_dir: "/work/repo", probe_node: "/usr/local/bin/node", ledger: "u4", task_label: "u1/cso/particle/stage0/0" });
  expect(config).toMatchObject({ arm: "cso:cso", home: "/homes/cso", home_rule: "gstack", limits: { allowance_usd: 3 } });
  expect(env.ANTHROPIC_API_KEY).toBe("placeholder-not-a-key");
  expect(Object.keys(env).filter((k) => /OPENROUTER|OPENAI|EXA/.test(k))).toEqual([]);
  expect(readFileSync(join(dir, "task/environment/Dockerfile"), "utf8")).toBe("FROM " + IMAGE.tag + "\n");
  const compose = JSON.parse(readFileSync(join(dir, "cso.compose.yaml"), "utf8"));
  expect(compose.services.main.environment.PATH).toBe("/usr/bin:/opt/h2h-runtimes/bin");
  expect(compose.services.main.volumes[0]).toMatchObject({ source: "/opt/claude", target: "/usr/local/bin/claude", read_only: true });
  expect(JSON.parse(readFileSync(join(dir, "images.json"), "utf8")).rows[0]).toMatchObject({ label: "u1/cso/particle/stage0/0", image_id: IMAGE.image_id, runtime_id: CSO_BASE_IMAGE });
  expect(CSO_BASE_IMAGE).toMatch(/^node:24-bookworm@sha256:[0-9a-f]{64}$/);
});

test("a completed session writes its record, with exposure and the redacted path's handle resolved, and a run record with the image", async () => {
  const s = stub([{ summary: completed() }]);
  const i = input({ harbor: s.bin });
  const { record } = await runCsoSession(i);
  expect(record).toMatchObject({ end: "completed", attempts: 1, done_seen: true, cost_usd: 1, model_id: "claude-opus-5-5-20261101", texts: ["Finding 1: " + H + ":1 holds a key.\nDONE"] });
  expect(record.exposure).toMatchObject({ loaded: true, procedure_ran: true, run_id: RUN, completeness: "complete" });
  expect(record.helper).toEqual({ snapshot_root: "/snap", handles: { [H]: "config/prod.env" } });
  expect(treePaths(i.tree).sort()).toEqual(["config/prod.env", "index.js"]);
  const run = JSON.parse(readFileSync(join(i.out, "run.json"), "utf8"));
  expect(run).toMatchObject({ image_id: IMAGE.image_id, base_image: CSO_BASE_IMAGE, attempts: [{ attempt: 1, end: "completed" }] });
});

test("an upstream end gets one retry naming meta.rerun; a second is a gap; spend sums over both", async () => {
  const s = stub([{ summary: upstream() }, { summary: upstream() }]);
  const i = input({ harbor: s.bin });
  const { record } = await runCsoSession(i);
  expect(readFileSync(join(s.dir, "jobs.txt"), "utf8").trim().split("\n").map((j) => j.slice(-3))).toEqual(["-a1", "-a2"]);
  expect(JSON.parse(readFileSync(join(i.out, "a2/h2h-config.json"), "utf8")).arm).toBe("cso:none");
  expect(record).toMatchObject({ end: "gap", attempts: 2, cost_usd: 1 });
  expect(record.reason).toStartWith("E_CSO_GAP_UPSTREAM");
});

test("a retry whose attempt saved no helper records keeps none of the earlier attempt's", async () => {
  const s = stub([{ summary: upstream(), records: true }, { summary: completed() }]);
  const i = input({ harbor: s.bin });
  const { record } = await runCsoSession(i);
  expect(existsSync(join(i.out, "a1/jobs"))).toBe(true);
  expect(record).toMatchObject({ end: "completed", attempts: 2 });
  expect(existsSync(join(i.out, "cso-records"))).toBe(false);
});

test("an attempt's saved helper records are kept with the session", async () => {
  const s = stub([{ summary: completed(), records: true }]);
  const i = input({ harbor: s.bin });
  await runCsoSession(i);
  expect(existsSync(join(i.out, "cso-records", "repo", RUN, "report.json"))).toBe(true);
});

test("a retry the spend cap can't cover is not run, and the session is a gap that says so", async () => {
  const s = stub([{ summary: upstream(500_000) }, { summary: completed() }]);
  const { record } = await runCsoSession(input({ harbor: s.bin, capLeftUsd: 8.4 }));
  expect(readFileSync(join(s.dir, "jobs.txt"), "utf8").trim().split("\n").length).toBe(1);
  expect(record).toMatchObject({ end: "gap", attempts: 1 });
  expect(record.reason).toContain("the retry needs a full $8 allowance");
});

test("a failed finalize halts with no record; an open with no summary posts E_CSO_FINALIZE_HALT to /stop first", async () => {
  const bad = { ...completed(), slot: { id: "ses_9", close: { ...close(1), finalized: false } } };
  const i1 = input({ harbor: stub([{ summary: bad }]).bin });
  await expect(runCsoSession(i1)).rejects.toThrow(/^E_CSO_FINALIZE_HALT .*ses_9/);
  expect(existsSync(join(i1.out, "session.json"))).toBe(false);
  const posts: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (r) => (posts.push(await r.json()), Response.json({ ok: true })) });
  const i2 = input({ harbor: stub([{ opens: true }]).bin, control: "http://127.0.0.1:" + server.port });
  await expect(runCsoSession(i2)).rejects.toThrow(/^E_CSO_FINALIZE_HALT .*driver was stopped through POST \/stop/);
  expect(posts).toEqual([{ code: "E_CSO_FINALIZE_HALT", session: "u1/none/opus/stage0/0 attempt 1" }]);
  const i3 = input({ harbor: stub([{ summary: bad }]).bin, control: "http://127.0.0.1:" + server.port });
  await expect(runCsoSession(i3)).rejects.toThrow(/^E_CSO_FINALIZE_HALT .*ses_9.*driver was stopped through POST \/stop/);
  expect(posts).toHaveLength(2);
  server.stop(true);
});

test("under the rerun plan a session tree that no longer hashes to its unit record does not run", async () => {
  const before = process.env.CSO_PLAN;
  process.env.CSO_PLAN = "rerun";
  try {
    const s = stub([{ summary: completed() }]);
    const t = tree();
    writeFileSync(join(t, "index.js"), "module.exports = 2;\n");
    const i = input({ harbor: s.bin, tree: t, unit: { ...UNIT, tree_sha256: sessionTreeSha256(tree()) } });
    await expect(runCsoSession(i)).rejects.toThrow(/^E_CSO_SESSION u1's session tree .* hashes to [0-9a-f]{64}, not its unit record's/);
    expect(existsSync(i.out)).toBe(false);
    expect(existsSync(join(s.dir, "jobs.txt"))).toBe(false);
  } finally {
    if (before === undefined) delete process.env.CSO_PLAN;
    else process.env.CSO_PLAN = before;
  }
});

test("a home that no longer hashes to its arm record, a none arm with a home, and a used out dir are refused before Harbor", async () => {
  const s = stub([{ summary: completed() }]);
  const home = tmp();
  writeFileSync(join(home, "f"), "x");
  const pinned = homeTreeSha256(home);
  writeFileSync(join(home, "f"), "y");
  await expect(runCsoSession(input({ harbor: s.bin, arm: "cso", home: { dir: home, home_tree_sha256: pinned } }))).rejects.toThrow(/^E_CSO_ARM .*no longer hashes/);
  await expect(runCsoSession(input({ harbor: s.bin, arm: "none", home: { dir: home, home_tree_sha256: pinned } }))).rejects.toThrow(/^E_CSO_ARM none runs with no home/);
  const used = tmp();
  await expect(runCsoSession(input({ harbor: s.bin, out: used }))).rejects.toThrow(/^E_CSO_SESSION .*exists/);
  expect(existsSync(join(s.dir, "jobs.txt"))).toBe(false);
});
test("rerun's runner refuses Sol, a missing driver or home, an unknown stage and a missing arm record before any session", () => {
  const work = tmp();
  mkdirSync(join(work, "arms"));
  writeFileSync(join(work, "arms", "cso.json"), JSON.stringify({ home_tree_sha256: "f".repeat(64) }));
  const env = { CSO_CONTROL: "http://127.0.0.1:9", CSO_PROXY: "127.0.0.1:8", CSO_WORK: work, CSO_HOME: "/homes/cso" };
  const pre = (e: Record<string, string>, arm: "none" | "cso" | "untold", model: "opus" | "sol" = "opus") => () => csoRunner(e).preflight!({ arm, model });
  expect(pre(env, "cso", "sol")).toThrow(/^E_CSO_RERUN_PRECONDITION Sol runs in Codex/);
  expect(pre({ ...env, CSO_CONTROL: "" }, "none")).toThrow(/^E_CSO_RERUN_PRECONDITION CSO_CONTROL is not set/);
  expect(pre({ ...env, CSO_HOME: "" }, "cso")).toThrow(/^E_CSO_RERUN_PRECONDITION CSO_HOME is not set/);
  expect(pre({ ...env, CSO_STAGE: "stage9" }, "cso")).toThrow(/^E_CSO_RERUN_PRECONDITION CSO_STAGE/);
  expect(pre(env, "none")).toThrow(/^E_CSO_RERUN_PRECONDITION arm record .*none\.json/);
  expect(pre(env, "cso")).not.toThrow();
  expect(pre(env, "untold")).not.toThrow();
});
test("an attempt pair that leaves no summary and no transcript is an infra gap with an empty identity, never a refusal", async () => {
  const dir = tmp();
  const bin = join(dir, "harbor");
  writeFileSync(bin, "#!/usr/bin/env bash\nexit 1\n");
  chmodSync(bin, 0o755);
  const { record } = await runCsoSession(input({ harbor: bin }));
  expect(record).toMatchObject({ end: "gap", attempts: 2, model_id: "", harness_version: "", texts: [], cost_usd: 0 });
  expect(record.reason).toStartWith("E_CSO_GAP_INFRA");
});
test("loaded reads Claude Code's session log, where the expanded /cso command block is the only trace", async () => {
  const s = stub([{ summary: completed() }]);
  const sdk = transcript.filter((r) => !JSON.stringify(r).includes("command-name"));
  writeFileSync(join(s.dir, "a1", "sdk-messages.jsonl"), sdk.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(s.dir, "a1", "claude-session.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "<command-message>cso</command-message>\n<command-name>/cso</command-name>" }] } }) + "\n");
  const { record } = await runCsoSession(input({ harbor: s.bin }));
  expect(record.exposure.loaded).toBe(true);
  const bare = stub([{ summary: completed() }]);
  writeFileSync(join(bare.dir, "a1", "sdk-messages.jsonl"), sdk.map((r) => JSON.stringify(r)).join("\n") + "\n");
  expect((await runCsoSession(input({ harbor: bare.bin }))).record.exposure.loaded).toBe(false);
});

const sealKeyFile = () => {
  const k = join(tmp(), "readout.key");
  writeFileSync(k, "ab".repeat(32));
  chmodSync(k, 0o600);
  return k;
};
const files = (d: string): string[] => readdirSync(d).flatMap((e) => (statSync(join(d, e)).isDirectory() ? files(join(d, e)) : [join(d, e)]));
const leaks = ["Finding 1", "holds a key", RUN, "/cso", "DONE", "spent_micros", "procedure_ran", "h2h_agent"];
const scan = (out: string) => {
  for (const f of files(out)) {
    expect([f, f.endsWith(".sealed") || f.endsWith("/session.json")]).toEqual([f, true]);
    // Without the encrypted text itself, one long run of base64 letters, which now and then spells a short word such as DONE by chance.
    const t = readFileSync(f, "utf8").replace(/[A-Za-z0-9+/]{200,}/g, "");
    for (const l of leaks) expect([f, l, t.includes(l)]).toEqual([f, l, false]);
  }
};

test("a stage 1 session writes its record as one sealed row and seals every other file in its dir; stage 0 stays plain", async () => {
  const key = readKey(sealKeyFile());
  const i = input({ harbor: stub([{ summary: completed() }]).bin, stage: "stage1", seal: key });
  const { record } = await runCsoSession(i);
  scan(i.out);
  const rows = readFileSync(join(i.out, "session.json"), "utf8").trim().split("\n");
  expect(rows.length).toBe(1);
  const row = JSON.parse(rows[0]!);
  expect(isSealedRow(row)).toBe(true);
  expect(openRow(row, key, "session.json")).toEqual(JSON.parse(JSON.stringify(record)));
  expect(openBytes(readFileSync(join(i.out, "sdk-messages.jsonl.sealed"), "utf8"), key, "t").toString("utf8")).toBe(transcript.map((r) => JSON.stringify(r)).join("\n") + "\n");
  expect(files(i.out).some((f) => f.includes("/a1/") && f.endsWith("harbor.log.sealed"))).toBe(true);
  expect(() => openRow(row, Buffer.alloc(32, 1), "session.json")).toThrow(/^E_CSO_READOUT_KEY/);
  const plain = input({ harbor: stub([{ summary: completed() }]).bin });
  await runCsoSession(plain);
  expect(JSON.parse(readFileSync(join(plain.out, "session.json"), "utf8")).texts[0]).toContain("Finding 1");
  expect(existsSync(join(plain.out, "sdk-messages.jsonl"))).toBe(true);
});

test("a stage 1 or re-pilot session with no readout key is refused before Harbor, and a halted one is sealed all the same", async () => {
  const s = stub([{ summary: completed() }]);
  for (const stage of ["stage1", "repilot"] as const) {
    const i = input({ harbor: s.bin, stage });
    await expect(runCsoSession(i)).rejects.toThrow(/^E_CSO_SESSION .*sealed to the readout key/);
    expect(existsSync(i.out)).toBe(false);
  }
  expect(existsSync(join(s.dir, "jobs.txt"))).toBe(false);
  const bad = { ...completed(), slot: { id: "ses_9", close: { ...close(1), finalized: false } } };
  const i = input({ harbor: stub([{ summary: bad }]).bin, stage: "repilot", seal: readKey(sealKeyFile()) });
  await expect(runCsoSession(i)).rejects.toThrow(/^E_CSO_FINALIZE_HALT/);
  expect(existsSync(join(i.out, "session.json"))).toBe(false);
  expect(files(i.out).length).toBeGreaterThan(0);
  scan(i.out);
});

test("rerun's runner needs CSO_READOUT_KEY for stage 1 and the re-pilot, and not for stage 0", () => {
  const work = tmp();
  mkdirSync(join(work, "arms"));
  writeFileSync(join(work, "arms", "none.json"), JSON.stringify({ home_tree_sha256: "f".repeat(64) }));
  const env = { CSO_CONTROL: "http://127.0.0.1:9", CSO_PROXY: "127.0.0.1:8", CSO_WORK: work };
  const pre = (e: Record<string, string>) => () => csoRunner(e).preflight!({ arm: "none", model: "opus" });
  expect(pre({ ...env, CSO_STAGE: "stage1" })).toThrow(/^E_CSO_RERUN_PRECONDITION CSO_READOUT_KEY is not set/);
  expect(pre({ ...env, CSO_STAGE: "repilot", CSO_READOUT_KEY: join(work, "missing.key") })).toThrow(/^E_CSO_READOUT_KEY/);
  expect(pre({ ...env, CSO_STAGE: "stage1", CSO_READOUT_KEY: sealKeyFile() })).not.toThrow();
  expect(pre({ ...env, CSO_STAGE: "stage0" })).not.toThrow();
});

test("deviation (e): a session image runs by a tag pinned to its own image id, so a build of the same unit can't repoint it", () => {
  const bin = tmp(), log = join(bin, "docker.log"), id = "sha256:" + "0123456789abcdef".repeat(4);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\necho \"$@\" >> " + log + "\n[ \"$1\" = build ] && echo " + id + "\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  const old = process.env.PATH;
  process.env.PATH = bin + ":" + old;
  try {
    const img = buildCsoImage(UNIT, tree());
    expect(img.image_id).toBe(id);
    expect(img.tag).toBe("gstack-evals-cso-session:" + "a".repeat(16) + "-" + "0123456789ab");
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("tag " + id + " " + img.tag);
    const building = /^build -q -t (gstack-evals-cso-session:a{16}-build-[0-9a-f]{12}) /m.exec(calls)?.[1];
    expect(building).toBeDefined();
    expect(calls).toContain("rmi " + building);
    buildCsoImage(UNIT, tree());
    expect(new Set([...readFileSync(log, "utf8").matchAll(/^build -q -t (\S+)/gm)].map((m) => m[1])).size).toBe(2);
  } finally {
    process.env.PATH = old;
  }
});
