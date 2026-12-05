// Builds a run directory for one Lane B batch: materialized tasks (digest-checked against
// tasks/tasks.json), arm tarballs, the proxy config and a Harbor JobConfig whose paths point
// at the VM layout launch.sh syncs (runner at <vm>/runner, run dir at <vm>/run).
// Usage: bun prepare-run.ts <run dir> <job name> <models csv> <arms csv> <arm tar dir> <attempts> <concurrent>
// An arms entry may set agent options per arm (grid.ts armSpec), e.g. gstack:told=investigate:system_prompt=claude-code-preset;
// the manifest records every arm's system_prompt, session_kind and told skill.
// Env: TB2 (terminal-bench-2 checkout at the pinned commit), VM_ROOT (the VM work dir, default in the code), NETWORK (default allowlist),
// TASK_SET (tb2, the default, or swebv-r3: R3's SWE-bench Verified list, materialized from SWEBV, a harbor-datasets checkout
// at the registry pin, with the patch exported from /testbed, less R3's drop list), TASKS (a comma list from the task set,
// default all; a task on R3's drop list is refused; or swerebench-r3a4: R3 amendment 4's SWE-rebench pool, materialized from
// SWEREBENCH, the pinned Harbor's export of the Hub package, each task checked against tasks/swerebench-r3a4.json),
// CELLS (a cells*.json file in config/, default cells.json), ARM_MANIFESTS (the arm manifest directory under quick/laneb,
// default arms/manifests).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadMultiLangPool, loadR3Drops, loadRebenchPool, loadSwebvTasks, materializeMultiLang, materializeRebench, materializeSwebv, materializeTb2, MULTILANG_POOL_FILE, MULTILANG_POOL_SHA256, R3_BAND_SHA256, R3_DROP_FILE, R3_DROP_SHA256, R3A4_POOL_FILE, R3A4_POOL_SHA256 } from "./materialize.ts";
import { armSpec, CLOSING_LINES, jobConfig, PROCEDURE_LINES, type AgentOptions } from "./grid.ts";

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

// Authenticates local SWEREBENCH_MULTILANG exports by canonical model-agnostic per-task payload digest
// (instruction.md, task.toml, tests/**). Always fails closed for counted preparation unless MULTILANG_PAYLOAD_PINS +
// MULTILANG_PAYLOAD_PINS_SHA256 are supplied (use --export-multilang-pins <out.json> to bootstrap pins without creating a job).
export function loadMultiLangPayloadPins(env: Record<string, string | undefined> = process.env): { file: string; sha256: string; digests: Map<string, string> } {
  const file = env.MULTILANG_PAYLOAD_PINS, want = env.MULTILANG_PAYLOAD_PINS_SHA256;
  if (!file || !want) {
    throw new Error("E_USAGE TASK_SET=swerebench-multilang requires MULTILANG_PAYLOAD_PINS and MULTILANG_PAYLOAD_PINS_SHA256 (run prepare-run.ts --export-multilang-pins <out.json> to bootstrap payload digests without creating a launchable job)");
  }
  if (!existsSync(file)) throw new Error(`E_USAGE MULTILANG_PAYLOAD_PINS ${file} does not exist`);
  const got = sha256(file);
  if (got !== want) throw new Error(`E_USAGE MULTILANG_PAYLOAD_PINS ${file} has sha256 ${got}, not MULTILANG_PAYLOAD_PINS_SHA256 ${want}`);
  const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const digests = new Map<string, string>();
  const rawMap = (doc.payload_digests && typeof doc.payload_digests === "object" && !Array.isArray(doc.payload_digests))
    ? (doc.payload_digests as Record<string, unknown>)
    : (doc.tasks && typeof doc.tasks === "object" && !Array.isArray(doc.tasks))
      ? Object.fromEntries(Object.entries(doc.tasks as Record<string, any>).map(([k, v]) => [k, v?.payloadDigest ?? v?.payload_digest]))
      : doc;
  for (const [k, v] of Object.entries(rawMap)) {
    if (typeof v !== "string" || !/^sha256:[0-9a-f]{64}$/.test(v)) {
      throw new Error(`E_USAGE MULTILANG_PAYLOAD_PINS ${file}: invalid digest for ${k}: ${JSON.stringify(v)}`);
    }
    digests.set(k, v);
  }
  return { file, sha256: got, digests };
}

// D1's task setup (harness mechanics): TASK_SETUP names Dockerfile lines appended after runtime-copy.Dockerfile in every
// task's environment image, never the verifier's, and TASK_SETUP_SHA256 the bytes they must have. With neither set, every
// Dockerfile is byte-identical to before.
export function taskSetupLines(env: Record<string, string | undefined> = process.env): string {
  const file = env.TASK_SETUP, want = env.TASK_SETUP_SHA256;
  if (!file && !want) return "";
  if (!file || !want) throw new Error("E_USAGE set TASK_SETUP and TASK_SETUP_SHA256 together");
  if (!existsSync(file)) throw new Error(`E_USAGE TASK_SETUP ${file} does not exist`);
  const got = sha256(file);
  if (got !== want) throw new Error(`E_USAGE TASK_SETUP ${file} has sha256 ${got}, not TASK_SETUP_SHA256 ${want}`);
  return "\n" + readFileSync(file, "utf8");
}

// Copies every arm's tar into <run>/arms. Each must be the preregistered bytes: its tar sha256 must equal the committed
// manifest's. Arms that share a tar (tar=<name>) share one copy of it in the run dir and one manifest.
export function stageArms(armsCsv: string, o: { armDir: string; run: string; root: string; armManifests: string; vm: string }) {
  const arms = armsCsv.split(",").map((entry) => {
    const { name, tar_name, ...options } = armSpec(entry);
    const file = tar_name ?? name;
    const tar = `${o.vm}/run/arms/${file}.tar`;
    const manifestPath = join(o.root, o.armManifests, `${file}.json`);
    const want = process.env.ALLOW_UNREGISTERED_ARMS === "1" && !existsSync(manifestPath) ? null : JSON.parse(readFileSync(manifestPath, "utf8")).tar.sha256;
    const gz = join(o.armDir, `${file}.tar.gz`);
    let got: string;
    let extra = {};
    if (existsSync(gz)) {
      copyFileSync(gz, join(o.run, "arms", `${file}.tar.gz`));
      const unpacked = Bun.spawnSync(["bash", "-c", 'gzip -dc "$1" | sha256sum; exit "${PIPESTATUS[0]}"', "bash", gz]);
      if (unpacked.exitCode !== 0) throw new Error(`arm ${name}: gzip exited ${unpacked.exitCode} unpacking ${gz}, so its tar is not checked`);
      got = unpacked.stdout.toString().split(" ")[0]!;
      extra = { gz_sha256: sha256(gz) };
    } else {
      copyFileSync(join(o.armDir, `${file}.tar`), join(o.run, "arms", `${file}.tar`));
      got = sha256(join(o.run, "arms", `${file}.tar`));
    }
    if (want !== null && got !== want) throw new Error(`arm ${name}: tar sha256 ${got} is not the preregistered ${want} (${o.armManifests}/${file}.json)`);
    return { name, tar, sha256: got, ...extra, options, ...(tar_name ? { tar_name } : {}) };
  });
  if (new Set(arms.map((a) => a.name)).size !== arms.length) throw new Error(`E_USAGE arms ${armsCsv}: an arm is named twice`);
  return arms;
}

if (import.meta.main) {
  if (Bun.argv[2] === "--export-multilang-pins") {
    const outFile = Bun.argv[3];
    if (!outFile) throw new Error("E_USAGE usage: prepare-run.ts --export-multilang-pins <out.json>");
    const here = import.meta.dir;
    const root = resolve(here, "..");
    const network = (process.env.NETWORK ?? "allowlist") as "allowlist" | "public";
    const runtimeStages = readFileSync(join(here, "runtime-stages.Dockerfile"), "utf8");
    const runtimeCopy = readFileSync(join(here, "runtime-copy.Dockerfile"), "utf8");
    const multilang = loadMultiLangPool(resolve(root, "../..", MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
    const ids = process.env.TASKS ? process.env.TASKS.split(",") : multilang.map((t) => t.id);
    const multilangDir = process.env.SWEREBENCH_MULTILANG ?? join(process.env.HOME ?? "", ".capy/work/ref/swe-rebench-multilang");
    const staging = mkdtempSync(join(tmpdir(), "multilang-pins-"));
    try {
      const payload_digests: Record<string, string> = {};
      for (const id of ids) {
        const entry = multilang.find((t) => t.id === id);
        if (!entry) throw new Error(`E_USAGE task ${id} is not in the swerebench-multilang task set`);
        const m = materializeMultiLang(multilangDir, entry, join(staging, id), { runtimeStages, runtimeCopy, network });
        payload_digests[id] = m.payloadDigest;
      }
      const doc = { schema: 1, pool_sha256: MULTILANG_POOL_SHA256, network, payload_digests };
      writeFileSync(resolve(outFile), JSON.stringify(doc, null, 2) + "\n");
      console.log(`${resolve(outFile)}: ${ids.length} MultiLang payload digest(s), sha256 ${sha256(resolve(outFile))}`);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    process.exit(0);
  }
  const [runArg, jobName, modelsCsv, armsCsv, armDir, attempts, concurrent] = Bun.argv.slice(2);
  if (!concurrent) throw new Error("E_USAGE usage: prepare-run.ts <run dir> <job name> <models csv> <arms csv> <arm tar dir> <attempts> <concurrent>");
  const here = import.meta.dir;
  const root = resolve(here, "..");
  const run = resolve(runArg);
  const tb2 = process.env.TB2 ?? join(process.env.HOME ?? "", ".capy/work/ref/terminal-bench-2");
  const vm = process.env.VM_ROOT ?? "/home/ubi/work";
  const network = (process.env.NETWORK ?? "allowlist") as "allowlist" | "public";
  const taskSet = process.env.TASK_SET ?? "tb2";
  if (taskSet !== "tb2" && taskSet !== "swebv-r3" && taskSet !== "swerebench-r3a4" && taskSet !== "swerebench-multilang") throw new Error(`E_USAGE TASK_SET ${taskSet} is not tb2, swebv-r3, swerebench-r3a4 or swerebench-multilang`);
  const cellsFile = process.env.CELLS ?? "cells.json";
  if (!/^cells[\w.-]*\.json$/.test(cellsFile) || !existsSync(join(root, "config", cellsFile))) throw new Error(`E_USAGE CELLS ${cellsFile} is not a cells*.json file in config/`);
  const armManifests = process.env.ARM_MANIFESTS ?? "arms/manifests";
  if (!/^[\w/-]+$/.test(armManifests) || !existsSync(join(root, armManifests))) throw new Error(`E_USAGE ARM_MANIFESTS ${armManifests} is not a directory under ${root}`);
  const cells = JSON.parse(readFileSync(join(root, "config", cellsFile), "utf8"));
  const runtimeStages = readFileSync(join(here, "runtime-stages.Dockerfile"), "utf8");
  const runtimeCopy = readFileSync(join(here, "runtime-copy.Dockerfile"), "utf8") + taskSetupLines();
  const band = taskSet === "swebv-r3" ? loadSwebvTasks(join(root, "tasks/swebv-r3.txt"), join(root, "tasks/swebv-r3.json"), R3_BAND_SHA256) : [];
  const drops = taskSet === "swebv-r3" ? loadR3Drops(join(root, R3_DROP_FILE), R3_DROP_SHA256, band.map((t) => t.task_id)) : [];
  const swebv = band.filter((t) => !drops.some((d) => d.task_id === t.task_id));
  const rebench = taskSet === "swerebench-r3a4" ? loadRebenchPool(join(root, R3A4_POOL_FILE), R3A4_POOL_SHA256) : [];
  const multilang = taskSet === "swerebench-multilang" ? loadMultiLangPool(resolve(root, "../..", MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256) : [];
  const all: string[] = taskSet === "swebv-r3" ? swebv.map((t) => t.task_id) : taskSet === "swerebench-r3a4" ? rebench.map((t) => t.task_id) : taskSet === "swerebench-multilang" ? multilang.map((t) => t.id) : JSON.parse(readFileSync(join(root, "tasks/final.json"), "utf8")).tasks;
  // tb2 also admits, when TASKS names it, any task tasks/tasks.json holds a digest for: the reserves and quick look 3's
  // extension, which the L1 TB2 twin draws on (L1 Amendment C).
  const selection = taskSet === "tb2" ? JSON.parse(readFileSync(join(root, "tasks/tasks.json"), "utf8")) : null;
  const known: string[] = selection ? [...all, ...[...selection.main, ...selection.reserves, ...(selection.extension ?? [])].map((t: any) => t.task_id)] : all;
  const final = process.env.TASKS ? process.env.TASKS.split(",") : all;
  for (const id of final) {
    const drop = drops.find((d) => d.task_id === id);
    if (drop) throw new Error(`E_USAGE task ${id} is on R3's drop list (${drop.reason}); it never runs`);
    if (!known.includes(id)) throw new Error(`E_USAGE task ${id} is not in the ${taskSet} task set`);
  }
  if (new Set(final).size !== final.length) throw new Error(`E_USAGE TASKS names a task twice`);
  if (existsSync(run)) throw new Error(`${run} exists; use a fresh run directory`);
  mkdirSync(join(run, "arms"), { recursive: true });

  const tasks: Record<string, unknown> = {};
  const exportDir = process.env.SWEREBENCH ?? join(process.env.HOME ?? "", ".capy/work/ref/swe-rebench-leaderboard");
  const multilangDir = process.env.SWEREBENCH_MULTILANG ?? join(process.env.HOME ?? "", ".capy/work/ref/swe-rebench-multilang");
  let mlPins: ReturnType<typeof loadMultiLangPayloadPins> | null = null;
  if (taskSet === "swerebench-r3a4") {
    for (const id of final) tasks[id] = materializeRebench(exportDir, rebench.find((t) => t.task_id === id)!, join(run, "tasks", id), { runtimeStages, runtimeCopy, network });
  } else if (taskSet === "swerebench-multilang") {
    mlPins = loadMultiLangPayloadPins();
    for (const id of final) {
      const expectedPayloadDigest = mlPins.digests.get(id);
      if (!expectedPayloadDigest) throw new Error(`E_USAGE ${id}: missing from MULTILANG_PAYLOAD_PINS ${mlPins.file}`);
      tasks[id] = materializeMultiLang(multilangDir, multilang.find((t) => t.id === id)!, join(run, "tasks", id), {
        runtimeStages,
        runtimeCopy,
        network,
        expectedPayloadDigest,
      });
    }
  } else if (taskSet === "swebv-r3") {
    const root = process.env.SWEBV ?? join(process.env.HOME ?? "", ".capy/work/ref/harbor-datasets");
    for (const id of final) tasks[id] = materializeSwebv(root, swebv.find((t) => t.task_id === id)!, join(run, "tasks", id), { runtimeStages, runtimeCopy, network });
  } else {
    const expected = new Map<string, string>([...selection.main, ...selection.reserves, ...(selection.extension ?? [])].map((t: any) => [t.task_id, t.digest.replace(/^sha256:/, "")]));
    for (const id of final) {
      const m = materializeTb2(join(tb2, id), join(run, "tasks", id), { runtimeStages, runtimeCopy, network });
      if (m.sourceDigest !== expected.get(id)) throw new Error(`${id}: source digest ${m.sourceDigest} differs from tasks.json ${expected.get(id)}`);
      tasks[id] = m;
    }
  }
  const arms = stageArms(armsCsv, { armDir: armDir!, run, root, armManifests, vm });
  const models = modelsCsv.split(",").map((id) => {
    const m = cells.models.find((c: any) => c.id === id);
    if (!m) throw new Error(`unknown model ${id}`);
    return m;
  });
  copyFileSync(join(root, "config/proxy.json"), join(run, "proxy.json"));
  // A judge arm sets backend (grid.ts), so jobConfig emits judge_backend; on such a batch the judge agent resolves each
  // task's custody at runtime from <markers_dir>/<task>.json. One agent config serves every task in a judge rectangle, so
  // custody cannot be a static per-task kwarg; prepare-run points every judge arm at the run dir's judge-markers folder,
  // fills it below (prepareJudgeCustody, on every prepare path: a part, its relaunch and its attempt 2), and launch.sh syncs
  // the run dir to the VM. A non-judge or L1 arm gets no markers_dir, so its kwargs and job.json stay byte-identical.
  const hasJudge = arms.some((a) => (a.options as AgentOptions).backend);
  const judgeMarkersDir = `${vm}/run/judge-markers`;
  const multiLangRepoDirs = taskSet === "swerebench-multilang"
    ? [...new Set(Object.values(tasks).map((t: any) => String(t?.repoDir ?? "/testbed")))]
    : [];
  const repoDirOpt =
    taskSet === "swebv-r3" || taskSet === "swerebench-r3a4"
      ? { repo_dir: "/testbed" }
      : taskSet === "swerebench-multilang"
        ? { repo_dir: multiLangRepoDirs.length === 1 ? multiLangRepoDirs[0]! : "auto" }
        : {};
  const job = jobConfig({
    job_name: jobName, tasks_dir: `${vm}/run/tasks`, tasks: final, models,
    arms: arms.map(({ name, tar, sha256, options }) => ({ name, tar, sha256, ...options, ...((options as AgentOptions).backend ? { markers_dir: judgeMarkersDir } : {}) })),
    ...(cells.sdk_max_turns ? { sdk_max_turns: cells.sdk_max_turns } : {}),
    attempts: Number(attempts), n_concurrent: Number(concurrent), agent_dir: `${vm}/runner/agent`, runner_dir: `${vm}/runner`,
    base_url: "http://__GATEWAY__:8787", max_output_tokens: cells.max_output_tokens, verifier_timeout_multiplier: cells.verifier_timeout_multiplier,
    ...repoDirOpt,
  });
  writeFileSync(join(run, "job.json"), JSON.stringify(job, null, 2) + "\n");
  // When this batch has a judge arm, bundle the judge metering proxy into the run dir as one self-contained script. It
  // rides the run-dir sync launch.sh already does, so the VM needs no src/ checkout to run it; vm-run.sh starts it only
  // for a judge batch. It then builds the batch's per-task custody (judge-custody.ts) from the task sources in SWEREBENCH;
  // a task whose image will not list stops the prepare. A batch with no judge arm writes no extra file, so a non-judge or
  // L1 run dir stays byte-identical.
  if (hasJudge) {
    const src = resolve(here, "../../../lanes/harness-mechanics/judge/judge-proxy.ts");
    const built = Bun.spawnSync(["bun", "build", src, "--target=bun", "--outfile", join(run, "judge-proxy.js")]);
    if (built.exitCode !== 0) throw new Error(`judge-proxy bundle failed: ${built.stderr.toString().trim()}`);
    if (taskSet !== "swerebench-r3a4") throw new Error(`E_USAGE a judge arm runs only on swerebench-r3a4, whose task sources its custody reads, not ${taskSet}`);
    const { prepareJudgeCustody } = await import("../../../lanes/harness-mechanics/judge-custody.ts");
    console.log(`${run}: judge custody for ${(await prepareJudgeCustody(run, exportDir)).length} task(s)`);
  }
  if (process.env.ORACLE === "1") {
    const oracle = { ...job, job_name: `${jobName}-oracle`, n_attempts: 1, agents: [{ name: "oracle" }] };
    writeFileSync(join(run, "oracle.json"), JSON.stringify(oracle, null, 2) + "\n");
  }
  const git = (args: string[]) => Bun.spawnSync(["git", "-C", root, ...args]).stdout.toString().trim();
  const manifest = {
    job_name: jobName, created_at: new Date().toISOString(), network, task_set: taskSet, cells_file: cellsFile, arm_manifests: armManifests,
    ...(mlPins ? { multilang_payload_pins_sha256: mlPins.sha256 } : {}),
    git_head: git(["rev-parse", "HEAD"]), git_dirty: git(["status", "--porcelain", "--", "."]) !== "",
    wrapper_sha256: sha256(join(here, "prompt-wrapper.md")), persona_sha256: sha256(join(here, "agent/persona.json")),
    proxy_config_sha256: sha256(join(run, "proxy.json")), cells,
    arms: arms.map(({ options, ...arm }) => ({ ...arm, system_prompt: options.system_prompt ?? "sdk-default", session_kind: options.session_kind ?? "", told_skill: options.told ?? "",
      ...(options.gstack_hooks ? { gstack_hooks: options.gstack_hooks } : {}),
      ...(options.strip_snapshot ? { strip_snapshot: true } : {}),
      ...(options.checks_trust ? { checks_trust: true } : {}),
      ...(options.procedure_line ? { procedure_line: options.procedure_line, procedure_line_sha256: createHash("sha256").update(PROCEDURE_LINES[options.procedure_line as keyof typeof PROCEDURE_LINES]).digest("hex") } : {}),
      ...(options.closing_line ? { closing_line: options.closing_line, closing_line_sha256: createHash("sha256").update(CLOSING_LINES[options.closing_line as keyof typeof CLOSING_LINES]).digest("hex") } : {}) })), tasks,
  };
  writeFileSync(join(run, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`${run}: ${final.length} tasks x ${models.length} models x ${arms.length} arms x ${attempts} attempts, git ${manifest.git_head.slice(0, 7)}${manifest.git_dirty ? " (dirty)" : ""}`);
}
