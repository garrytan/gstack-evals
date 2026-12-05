// Turns Harbor task directories into Lane B task directories. Two sources:
// SWE-bench Verified (below) and Terminal-Bench 2.0 (materializeTb2). For SWE-bench Verified:
//  - the agent image is the task's own image plus an arm-neutral runtime layer (Claude Code, Node, Bun);
//  - grading moves to a separate verifier built from the pristine task image, which applies the agent's
//    patch from /logs/artifacts/model.patch and then runs the task's own test.sh unchanged;
//  - the agent phase gets the egress allowlist (only the metering proxy) and setup gets no network.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { printReading } from "../../../lanes/outcome-skills/statemachines/reports.ts";
import { PRINT_MARK, runScript } from "../../../lanes/outcome-skills/statemachines/testrun.ts";
import type { SmUnit } from "../../../lanes/outcome-skills/statemachines/unit.ts";

export function applyBlock(repoDir = "/testbed"): string {
  return `# laneb: separate verifier. Apply the agent's patch from the artifact, staging new files
# so the task's own \`git clean -fd\` keeps them, then run the task's grader unchanged.
mkdir -p /logs/verifier
cd ${repoDir}
if [ -s /logs/artifacts/model.patch ]; then
  git update-index -q --refresh >/dev/null 2>&1 || true
  if ! git apply --index --whitespace=nowarn /logs/artifacts/model.patch; then
    echo "laneb: model.patch did not apply"
    echo 0 > /logs/verifier/reward.txt
    exit 0
  fi
fi
`;
}

export const APPLY_BLOCK = applyBlock("/testbed");

export function treeDigest(dir: string): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  const h = createHash("sha256");
  for (const f of files.sort()) {
    const rel = relative(dir, f);
    h.update(rel + "\0" + createHash("sha256").update(readFileSync(f)).digest("hex") + "\n");
  }
  return h.digest("hex");
}

export function baseImage(dockerfile: string): string {
  const m = /^FROM\s+(\S+)/m.exec(dockerfile);
  if (!m) throw new Error("no FROM line");
  return m[1];
}

// A task's environment resources. SWE-bench Verified tasks run on the defaults below; a SWE-rebench task keeps its own.
export type Resources = { cpus: number; memory: string; storage: string };
const VERIFIED_RESOURCES: Resources = { cpus: 1, memory: "4G", storage: "10G" };
const VERIFIED_SOURCE = "harbor-datasets swebench-verified, converted to a separate verifier";

export function taskToml(agentTimeoutSec: number, verifierTimeoutSec: number, network: "allowlist" | "public", original: string, source: { label: string; resources: Resources } = { label: VERIFIED_SOURCE, resources: VERIFIED_RESOURCES }): string {
  const meta = /\[metadata\]([\s\S]*?)(?=\n\[|$)/.exec(original)?.[1]?.trim() ?? "";
  const { cpus, memory, storage } = source.resources;
  return [
    'schema_version = "1.4"',
    "",
    "[metadata]",
    meta,
    `laneb_source = "${source.label}"`,
    "",
    "[verifier]",
    `timeout_sec = ${verifierTimeoutSec.toFixed(1)}`,
    'environment_mode = "separate"',
    'network_mode = "public"',
    "",
    "[agent]",
    `timeout_sec = ${agentTimeoutSec.toFixed(1)}`,
    `network_mode = "${network}"`,
    "",
    "[environment]",
    `network_mode = "${network === "allowlist" ? "no-network" : "public"}"`,
    "build_timeout_sec = 1800.0",
    `cpus = ${cpus}`,
    `memory = '${memory}'`,
    `storage = '${storage}'`,
    "",
  ].join("\n");
}

// Every file of the source tests/ goes to the verifier and is copied into it, test.sh first. A source may pin its base
// image (image, written into both FROM lines), keep its own resources, and replace the verifier's uv install with its own
// setup lines (verifierSetup).
export function materialize(src: string, dest: string, opts: { runtimeStages: string; runtimeCopy: string; agentTimeoutSec: number; verifierTimeoutSec: number; network: "allowlist" | "public"; image?: string; source?: { label: string; resources: Resources }; verifierSetup?: string[]; repoDir?: string }) {
  const repoDir = safeContainerPath(opts.repoDir) || "/testbed";
  if (existsSync(dest)) rmSync(dest, { recursive: true });
  mkdirSync(join(dest, "environment"), { recursive: true });
  mkdirSync(join(dest, "tests"), { recursive: true });
  cpSync(join(src, "instruction.md"), join(dest, "instruction.md"));
  if (existsSync(join(src, "solution"))) {
    cpSync(join(src, "solution"), join(dest, "solution"), { recursive: true });
    const solve = join(dest, "solution", "solve.sh");
    writeFileSync(solve, readFileSync(solve, "utf8").trimEnd() + `\n\n# laneb: publish the oracle's change the way the agent does, for the separate verifier.\nmkdir -p /logs/artifacts && cd ${repoDir} && git add -A && git diff --cached --binary HEAD > /logs/artifacts/model.patch\n`, { mode: 0o755 });
  }
  const sourceDocker = readFileSync(join(src, "environment", "Dockerfile"), "utf8");
  const image = opts.image ?? baseImage(sourceDocker);
  const envDocker = opts.image ? sourceDocker.replace(/^FROM\s+\S+/m, `FROM ${opts.image}`) : sourceDocker;
  const testFiles = readdirSync(join(src, "tests")).filter((f) => f !== "test.sh").sort();
  for (const f of testFiles) {
    if (statSync(join(src, "tests", f)).isDirectory()) throw new Error(`${src}: tests/${f} is a directory; the verifier copies files only`);
    cpSync(join(src, "tests", f), join(dest, "tests", f));
  }
  writeFileSync(join(dest, "environment", "Dockerfile"), opts.runtimeStages + "\n" + envDocker.trimEnd() + "\n\n" + opts.runtimeCopy);
  const testSh = readFileSync(join(src, "tests", "test.sh"), "utf8");
  const body = testSh.replace(/^#!.*\n/, "");
  writeFileSync(join(dest, "tests", "test.sh"), "#!/bin/bash\n" + applyBlock(repoDir) + body, { mode: 0o755 });
  writeFileSync(
    join(dest, "tests", "Dockerfile"),
    [`FROM ${image}`, `WORKDIR ${repoDir}`, ...(opts.verifierSetup ?? ["RUN curl -LsSf https://astral.sh/uv/0.7.13/install.sh | sh"]), "RUN mkdir -p /logs /tests", `COPY ${["test.sh", ...testFiles].join(" ")} /tests/`, "RUN chmod +x /tests/test.sh", ""].join("\n"),
  );
  writeFileSync(join(dest, "task.toml"), taskToml(opts.agentTimeoutSec, opts.verifierTimeoutSec, opts.network, readFileSync(join(src, "task.toml"), "utf8"), opts.source));
  return { image, sourceDigest: treeDigest(src), digest: treeDigest(dest) };
}

// Terminal-Bench 2.0 tasks keep their shared verifier (test.sh inspects the container the agent
// leaves behind). The agent image becomes the task's published image plus the runtime layer, so it
// is built rather than pulled. Network per phase: allowlist for the agent (the metering proxy, which
// Harbor adds on its own, plus the OS and Python package registries the reference solutions use),
// public for the verifier (test.sh downloads uv and pytest).
export const TB2_AGENT_HOSTS = [
  "deb.debian.org",
  "security.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "pypi.org",
  "files.pythonhosted.org",
  "download.pytorch.org",
  "download-r2.pytorch.org",
  "dl-cdn.alpinelinux.org",
];

export function tb2TaskToml(original: string, network: "allowlist" | "public"): string {
  const sections: { name: string; lines: string[] }[] = [{ name: "", lines: [] }];
  for (const line of original.split("\n")) {
    const m = /^\[([^\]]+)\]\s*$/.exec(line.trim());
    if (m) sections.push({ name: m[1], lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  const get = (name: string) => {
    let s = sections.find((x) => x.name === name);
    if (!s) sections.push((s = { name, lines: [] }));
    return s;
  };
  const env = get("environment");
  env.lines = env.lines.filter((l) => !/^\s*(docker_image|network_mode)\s*=/.test(l));
  env.lines.push('network_mode = "public"');
  const agent = get("agent");
  agent.lines = agent.lines.filter((l) => !/^\s*(network_mode|allowed_hosts)\s*=/.test(l));
  agent.lines.push(`network_mode = "${network}"`);
  if (network === "allowlist") agent.lines.push(`allowed_hosts = [${TB2_AGENT_HOSTS.map((h) => `"${h}"`).join(", ")}]`);
  const verifier = get("verifier");
  verifier.lines = verifier.lines.filter((l) => !/^\s*network_mode\s*=/.test(l));
  verifier.lines.push('network_mode = "public"');
  const out: string[] = [];
  for (const s of sections) {
    if (s.name) out.push(`[${s.name}]`);
    out.push(...s.lines.filter((l) => l.trim() !== ""), "");
  }
  return out.join("\n").trimEnd() + "\n";
}

export function materializeTb2(src: string, dest: string, opts: { runtimeStages: string; runtimeCopy: string; network: "allowlist" | "public" }) {
  if (existsSync(dest)) rmSync(dest, { recursive: true });
  cpSync(src, dest, { recursive: true });
  const original = readFileSync(join(src, "task.toml"), "utf8");
  const image = /^\s*docker_image\s*=\s*"([^"]+)"/m.exec(original)?.[1];
  if (!image) throw new Error(`${src}: no docker_image in task.toml`);
  rmSync(join(dest, "environment"), { recursive: true });
  mkdirSync(join(dest, "environment"));
  writeFileSync(join(dest, "environment", "Dockerfile"), `${opts.runtimeStages}\nFROM ${image}\n\n${opts.runtimeCopy}`);
  writeFileSync(join(dest, "task.toml"), tb2TaskToml(original, opts.network));
  return { image, sourceDigest: treeDigest(src), digest: treeDigest(dest) };
}

// R3's SWE-bench Verified tasks (GEVA-101 prereg, section 4.8): the id list must hash to the prereg's sha256, the digest
// file must list exactly those ids, and each task directory must match its digest before it is materialized. Agent and
// verifier timeouts stay the dataset's own (task.toml [agent] and [verifier] timeout_sec).
export const R3_BAND_SHA256 = "5d555f1ff7eb6d7f3b5fb760ad46992ab5fb49d975f4cbd4585a0cfa637fdc67";

export type SwebvTask = { task_id: string; registry: { git_url: string; git_commit_id: string; path: string }; digest: string; digest_files: number };

export function loadSwebvTasks(listPath: string, digestsPath: string, wantSha256: string): SwebvTask[] {
  const raw = readFileSync(listPath);
  const got = createHash("sha256").update(raw).digest("hex");
  if (got !== wantSha256) throw new Error(`${listPath}: sha256 ${got} is not the preregistered ${wantSha256}`);
  const doc = JSON.parse(readFileSync(digestsPath, "utf8")) as { band_sha256: string; tasks: SwebvTask[] };
  if (doc.band_sha256 !== wantSha256) throw new Error(`${digestsPath}: band_sha256 ${doc.band_sha256} is not ${wantSha256}`);
  const ids = raw.toString("utf8").split("\n").filter(Boolean);
  const listed = doc.tasks.map((t) => t.task_id);
  if (listed.join("\n") !== ids.join("\n")) throw new Error(`${digestsPath}: its tasks are not the ids in ${listPath}, in order`);
  return doc.tasks;
}

// R3's drop list (Captain ruling on GEVA-177's finding, GST-941): GEVA-177's r3-drop-list.json, committed byte for byte
// as R3 amendment 3's drop-list.py.txt writes it. Its dropped tasks leave the screen's run, its oracle job and its
// coverage; each carries its reason and both oracle passes' evidence with their digests. The file must hash to
// R3_DROP_SHA256, name R3's band, list band tasks that failed both passes, once each, match its own id digests, and drop
// no task in the pilot draw. The band file, its sha256 and the pilot draw stay.
export const R3_DROP_FILE = "tasks/swebv-r3-drop.json";
export const R3_DROP_SHA256 = "1f801fb38283714510fd850ddb59068c29f5e2a5a15d444f9055774df8ab26dc";

export type R3Drop = { task_id: string; reason: string };

export function loadR3Drops(path: string, wantSha256: string, band: string[]): R3Drop[] {
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const raw = readFileSync(path);
  if (sha(raw) !== wantSha256) throw new Error(`${path}: sha256 ${sha(raw)} is not the pinned ${wantSha256}`);
  const doc = JSON.parse(raw.toString("utf8")) as {
    band_file_sha256: string;
    band_size: number;
    dropped: { task: string; reason: string; pass1?: { result?: string }; pass2?: { result?: string } }[];
    dropped_ids_sha256: string;
    kept_size: number;
    kept_ids_sha256: string;
    pilot_tasks: string[];
    pilot_dropped: string[];
  };
  if (doc.band_file_sha256 !== R3_BAND_SHA256 || doc.band_size !== band.length) throw new Error(`${path}: band_file_sha256 ${doc.band_file_sha256} with band_size ${doc.band_size} is not R3's band (${R3_BAND_SHA256}, ${band.length} tasks)`);
  const seen = new Set<string>();
  for (const d of doc.dropped) {
    if (!band.includes(d.task)) throw new Error(`${path}: ${d.task} is not a band task`);
    if (seen.has(d.task)) throw new Error(`${path}: ${d.task} is listed twice`);
    if (typeof d.reason !== "string" || !d.reason.trim()) throw new Error(`${path}: ${d.task} has no reason`);
    if (d.pass1?.result !== "fail" || d.pass2?.result !== "fail") throw new Error(`${path}: ${d.task} did not fail both oracle passes`);
    seen.add(d.task);
  }
  const listing = (ids: string[]) => sha([...ids].sort().map((i) => i + "\n").join(""));
  const kept = band.filter((id) => !seen.has(id));
  if (doc.dropped_ids_sha256 !== listing([...seen]) || doc.kept_size !== kept.length || doc.kept_ids_sha256 !== listing(kept)) throw new Error(`${path}: dropped_ids_sha256, kept_size or kept_ids_sha256 does not match its dropped tasks`);
  const inPilot = [...new Set([...doc.pilot_tasks.filter((id) => seen.has(id)), ...doc.pilot_dropped])];
  if (inPilot.length) throw new Error(`${path}: drops tasks in the pilot draw: ${inPilot.join(", ")}`);
  return doc.dropped.map((d) => ({ task_id: d.task, reason: d.reason }));
}

function tomlNumber(text: string, section: string, key: string): number | null {
  const body = new RegExp(`^\\[${section}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
  const v = new RegExp(`^\\s*${key}\\s*=\\s*([0-9.]+)`, "m").exec(body)?.[1];
  return v === undefined ? null : Number(v);
}

export function materializeSwebv(root: string, task: SwebvTask, dest: string, opts: { runtimeStages: string; runtimeCopy: string; network: "allowlist" | "public" }) {
  const src = join(root, task.registry.path);
  const sourceDigest = treeDigest(src);
  if ("sha256:" + sourceDigest !== task.digest) throw new Error(`${task.task_id}: source digest sha256:${sourceDigest} differs from swebv-r3.json ${task.digest}`);
  const original = readFileSync(join(src, "task.toml"), "utf8");
  const agentTimeoutSec = tomlNumber(original, "agent", "timeout_sec");
  const verifierTimeoutSec = tomlNumber(original, "verifier", "timeout_sec");
  if (!agentTimeoutSec || !verifierTimeoutSec) throw new Error(`${task.task_id}: task.toml has no [agent] or [verifier] timeout_sec`);
  return materialize(src, dest, { ...opts, agentTimeoutSec, verifierTimeoutSec });
}

// R3 amendment 4's SWE-rebench pool (plan section 4): tasks/swerebench-r3a4.json must hash to R3A4_POOL_SHA256, and each
// task directory of the Harbor package export must match its digest before it is materialized. The verifier gets all of
// tests/, both FROM lines pin the base image by its linux/amd64 manifest digest, the task keeps its own cpus, memory and
// storage and its own timeouts, and the verifier runs the source environment's own setup lines in place of the uv install.
export const R3A4_POOL_FILE = "tasks/swerebench-r3a4.json";
export const R3A4_POOL_SHA256 = "7d2b2735cd50836364cc2c1fba9a2dd07a5ce42e9ea0f9c4b8d699b9e81ea1af";

export type RebenchTask = { task_id: string; created: string; repo: string; hub_ref: string; digest: string; digest_files: number; image: string; image_digest: string };

export function loadRebenchPool(path: string, wantSha256: string): RebenchTask[] {
  const raw = readFileSync(path);
  const got = createHash("sha256").update(raw).digest("hex");
  if (got !== wantSha256) throw new Error(`${path}: sha256 ${got} is not the pinned ${wantSha256}`);
  return (JSON.parse(raw.toString("utf8")) as { tasks: RebenchTask[] }).tasks;
}

function tomlString(text: string, section: string, key: string): string | null {
  const body = new RegExp(`^\\[${section}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
  return new RegExp(`^\\s*${key}\\s*=\\s*['"]?([^'"\\s]+)['"]?\\s*$`, "m").exec(body)?.[1] ?? null;
}

export function materializeRebench(root: string, task: RebenchTask, dest: string, opts: { runtimeStages: string; runtimeCopy: string; network: "allowlist" | "public" }) {
  const src = join(root, task.task_id);
  const sourceDigest = treeDigest(src);
  if ("sha256:" + sourceDigest !== task.digest) throw new Error(`${task.task_id}: source digest sha256:${sourceDigest} differs from swerebench-r3a4.json ${task.digest}`);
  const original = readFileSync(join(src, "task.toml"), "utf8");
  const agentTimeoutSec = tomlNumber(original, "agent", "timeout_sec");
  const verifierTimeoutSec = tomlNumber(original, "verifier", "timeout_sec");
  if (!agentTimeoutSec || !verifierTimeoutSec) throw new Error(`${task.task_id}: task.toml has no [agent] or [verifier] timeout_sec`);
  const cpus = tomlNumber(original, "environment", "cpus"), memory = tomlString(original, "environment", "memory"), storage = tomlString(original, "environment", "storage");
  if (!cpus || !memory || !storage) throw new Error(`${task.task_id}: task.toml has no [environment] cpus, memory or storage`);
  const docker = readFileSync(join(src, "environment", "Dockerfile"), "utf8");
  if (baseImage(docker) !== task.image) throw new Error(`${task.task_id}: environment/Dockerfile is FROM ${baseImage(docker)}, not swerebench-r3a4.json's ${task.image}`);
  if (!/^sha256:[0-9a-f]{64}$/.test(task.image_digest)) throw new Error(`${task.task_id}: image_digest ${task.image_digest} is not a sha256 digest`);
  const verifierSetup = docker.split("\n").filter((l) => l.trim() && !/^FROM\s/i.test(l.trim()));
  return materialize(src, dest, {
    ...opts, agentTimeoutSec, verifierTimeoutSec, image: `${task.image.replace(/:[^:/]+$/, "")}@${task.image_digest}`,
    source: { label: "swe-rebench leaderboard Hub package, converted to a separate verifier", resources: { cpus, memory, storage } }, verifierSetup,
  });
}

// R3 amendment 4's drop list (plan section 4 items 5 and 6), as r3/drop-list.py writes it: it must hash to the sha256 the
// run record names, name the pinned pool, list pool tasks that failed either oracle pass, once each, and match its own id
// digests. A drop list of more than a quarter of the pool stops the attempt before any model call.
export type R3a4Drop = { task_id: string; reason: string };

export function loadR3a4Drops(path: string, wantSha256: string, pool: string[]): R3a4Drop[] {
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  if (!/^[0-9a-f]{64}$/.test(wantSha256)) throw new Error(`E_USAGE the drop list's expected sha256 ${JSON.stringify(wantSha256)} is not a sha256; pass the run record's`);
  const raw = readFileSync(path);
  if (sha(raw) !== wantSha256) throw new Error(`${path}: sha256 ${sha(raw)} is not the run record's ${wantSha256}`);
  const doc = JSON.parse(raw.toString("utf8")) as { pool_file_sha256: string; pool_size: number; dropped: { task: string; reason: string; pass1?: { result?: string }; pass2?: { result?: string } }[]; dropped_ids_sha256: string; kept_size: number; kept_ids_sha256: string };
  if (doc.pool_file_sha256 !== R3A4_POOL_SHA256 || doc.pool_size !== pool.length) throw new Error(`${path}: pool_file_sha256 ${doc.pool_file_sha256} with pool_size ${doc.pool_size} is not the pinned pool (${R3A4_POOL_SHA256}, ${pool.length} tasks)`);
  const seen = new Set<string>();
  for (const d of doc.dropped) {
    if (!pool.includes(d.task)) throw new Error(`${path}: ${d.task} is not a pool task`);
    if (seen.has(d.task)) throw new Error(`${path}: ${d.task} is listed twice`);
    if (typeof d.reason !== "string" || !d.reason.trim()) throw new Error(`${path}: ${d.task} has no reason`);
    if (d.pass1?.result !== "fail" && d.pass2?.result !== "fail") throw new Error(`${path}: ${d.task} failed neither oracle pass`);
    seen.add(d.task);
  }
  const listing = (ids: string[]) => sha([...ids].sort().map((i) => i + "\n").join(""));
  const kept = pool.filter((id) => !seen.has(id));
  if (doc.dropped_ids_sha256 !== listing([...seen]) || doc.kept_size !== kept.length || doc.kept_ids_sha256 !== listing(kept)) throw new Error(`${path}: dropped_ids_sha256, kept_size or kept_ids_sha256 does not match its dropped tasks`);
  if (seen.size * 4 > pool.length) throw new Error(`${path}: ${seen.size} of ${pool.length} pool tasks failed the oracle preflight, more than a quarter; the attempt stops before any model call and the Captain gets the record`);
  return doc.dropped.map((d) => ({ task_id: d.task, reason: d.reason }));
}

// Audited SWE-bench-Live/MultiLang pool (wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-frame.json): 642
// non-Python units across 8 languages, each pinned to its linux/amd64 container manifest digest.
export const MULTILANG_POOL_FILE = "wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-frame.json";
export const MULTILANG_POOL_SHA256 = "0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca";
export const MULTILANG_DATASET = "SWE-bench-Live/MultiLang";
export const MULTILANG_DATASET_REVISION = "eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3";
const MULTILANG_SOURCE_LABEL = "SWE-bench-Live/MultiLang @ eb09c2e5 (o-frame.json), converted to a separate verifier";
const MULTILANG_RESOURCES: Resources = { cpus: 2, memory: "8G", storage: "16G" };
const SM_REQUIRED_FILES = ["fix.patch", "test.patch", "issue.md", "parser.py", "harbor/task.toml", "harbor/environment/Dockerfile", "harbor/instruction.md"] as const;

export type MultiLangPoolTask = {
  id: string;
  repo: string;
  month: string;
  language: string;
  entry: string;
  licence: string;
  digest: string;
};

export function loadMultiLangPool(path: string, wantSha256: string = MULTILANG_POOL_SHA256): MultiLangPoolTask[] {
  const raw = readFileSync(path);
  const got = createHash("sha256").update(raw).digest("hex");
  if (got !== wantSha256) throw new Error(`${path}: sha256 ${got} is not the pinned ${wantSha256}`);
  const doc = JSON.parse(raw.toString("utf8")) as {
    schema?: string;
    source?: { dataset?: string; revision?: string };
    units?: MultiLangPoolTask[];
  };
  if (doc.schema !== "h2h-o-frame.v1" || !Array.isArray(doc.units)) throw new Error(`${path}: not an h2h-o-frame.v1 pool`);
  if (doc.source?.dataset !== MULTILANG_DATASET || doc.source?.revision !== MULTILANG_DATASET_REVISION) {
    throw new Error(`${path}: source is ${JSON.stringify(doc.source?.dataset)}@${JSON.stringify(doc.source?.revision)}, not ${MULTILANG_DATASET}@${MULTILANG_DATASET_REVISION}`);
  }
  for (const u of doc.units) {
    if (!u || typeof u.id !== "string" || !u.id || typeof u.language !== "string" || !u.language || !/^sha256:[0-9a-f]{64}$/.test(u.digest)) {
      throw new Error(`${path}: invalid MultiLang pool entry ${JSON.stringify(u?.id ?? u)}`);
    }
  }
  return doc.units;
}

const MULTILANG_GRADE_PY = [
  "#!/usr/bin/env python3",
  "import json",
  "import os",
  "import re",
  "import subprocess",
  "import sys",
  "from pathlib import Path",
  "",
  "TESTS_DIR = Path(os.environ.get(\"LANEB_TESTS_DIR\", \"/tests\"))",
  "REWARD_PATH = Path(os.environ.get(\"LANEB_REWARD_PATH\", \"/logs/verifier/reward.txt\"))",
  "MODEL_PATCH = Path(os.environ.get(\"LANEB_MODEL_PATCH\", \"/logs/artifacts/model.patch\"))",
  "",
  "",
  "def write_reward(v: int) -> None:",
  "    REWARD_PATH.parent.mkdir(parents=True, exist_ok=True)",
  "    REWARD_PATH.write_text(f\"{v}\\n\", encoding=\"utf-8\")",
  "",
  "",
  "def resolve_repo_dir(spec: dict) -> Path:",
  "    override = os.environ.get(\"LANEB_REPO_DIR\", \"\").strip()",
  "    marker = Path(\"/etc/laneb-repo-dir\")",
  "    marked = marker.read_text(encoding=\"utf-8\").strip() if marker.is_file() else \"\"",
  "    candidates = [override, spec.get(\"repo_dir\", \"\"), marked, os.getcwd(), \"/testbed\", \"/testbed/repo\"]",
  "    for c in candidates:",
  "        if c and (Path(c) / \".git\").exists():",
  "            return Path(c)",
  "    for c in candidates:",
  "        if c and Path(c).is_dir():",
  "            return Path(c)",
  "    raise RuntimeError(\"no repository directory found\")",
  "",
  "",
  "def apply_patch(repo_dir: Path, patch_path: Path, label: str, stage: bool = False) -> bool:",
  "    if not patch_path.exists() or patch_path.stat().st_size == 0:",
  "        return True",
  "    if stage:",
  "        subprocess.run([\"git\", \"update-index\", \"-q\", \"--refresh\"], cwd=str(repo_dir), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "        ap = subprocess.run([\"git\", \"apply\", \"--index\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "        if ap.returncode != 0:",
  "            ap = subprocess.run([\"git\", \"apply\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "        if ap.returncode != 0:",
  "            sys.stderr.write(f\"laneb: {label} did not apply\\n\")",
  "            return False",
  "        return True",
  "    ap = subprocess.run([\"git\", \"apply\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "    if ap.returncode != 0:",
  "        ap = subprocess.run([\"git\", \"apply\", \"--3way\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "    if ap.returncode != 0:",
  "        sys.stderr.write(f\"laneb: {label} did not apply\\n\")",
  "        return False",
  "    return True",
  "",
  "",
  "def grade_log(spec: dict, parser_src: str, log_text: str) -> int:",
  "    ns = {\"__name__\": \"dataset_parser\"}",
  "    exec(compile(parser_src, \"parser.py\", \"exec\"), ns)",
  "    parsed = ns[\"parser\"](log_text)",
  "    if not isinstance(parsed, dict):",
  "        raise RuntimeError(f\"parser returned {type(parsed).__name__}, expected dict\")",
  "    f2p = list(spec.get(\"f2p\") or [])",
  "    p2p = list(spec.get(\"p2p\") or [])",
  "    if not f2p:",
  "        return 0",
  "    for tid in f2p + p2p:",
  "        if str(parsed.get(tid)) != \"pass\":",
  "            return 0",
  "    return 1",
  "",
  "",
  "def main() -> int:",
  "    spec = json.loads((TESTS_DIR / \"eval_spec.json\").read_text(encoding=\"utf-8\"))",
  "    parser_src = (TESTS_DIR / \"parser.py\").read_text(encoding=\"utf-8\")",
  "    if len(sys.argv) == 3 and sys.argv[1] == \"--grade-log\":",
  "        log_text = Path(sys.argv[2]).read_text(encoding=\"utf-8\", errors=\"replace\")",
  "        write_reward(grade_log(spec, parser_src, log_text))",
  "        return 0",
  "",
  "    repo_dir = resolve_repo_dir(spec)",
  "    work_dir_raw = os.environ.get(\"LANEB_WORK_DIR\", \"\").strip() or spec.get(\"work_dir\", \"\")",
  "    work_dir = Path(work_dir_raw) if work_dir_raw and Path(work_dir_raw).is_dir() else repo_dir",
  "",
  "    if not apply_patch(repo_dir, MODEL_PATCH, \"model.patch\", stage=True):",
  "        write_reward(0)",
  "        return 0",
  "    if not apply_patch(repo_dir, TESTS_DIR / \"test.patch\", \"test.patch\"):",
  "        write_reward(0)",
  "        return 0",
  "    if not apply_patch(repo_dir, TESTS_DIR / \"fix-tests.patch\", \"fix-tests.patch\"):",
  "        write_reward(0)",
  "        return 0",
  "",
  "    run_eval = TESTS_DIR / \"run_eval.sh\"",
  "    env = {**os.environ, \"LANEB_REPO_DIR\": str(repo_dir)}",
  "    res = subprocess.run(",
  "        [\"bash\", str(run_eval)],",
  "        cwd=str(work_dir),",
  "        stdin=subprocess.DEVNULL,",
  "        stdout=subprocess.PIPE,",
  "        stderr=subprocess.PIPE,",
  "        text=True,",
  "        errors=\"replace\",",
  "        env=env,",
  "    )",
  "    if re.search(r\"^SM_INFRA no_mark_dir$\", res.stderr, re.M):",
  "        sys.stderr.write(\"laneb: verifier report-freshness mark dir failed (SM_INFRA no_mark_dir)\\n\")",
  "        return 1",
  "",
  "    exits = [int(m.group(1)) for m in re.finditer(r\"^SM_EXIT (\\d+)$\", res.stderr, re.M)]",
  "    rebuild_count = int(spec.get(\"rebuild_count\") or 0)",
  "    raw_rule = spec.get(\"rebuild_rule\", \"applies\")",
  "    if isinstance(raw_rule, dict) and isinstance(raw_rule.get(\"applies\"), bool):",
  "        rebuild_applies = raw_rule[\"applies\"]",
  "    elif raw_rule in (\"applies\", \"exempt\"):",
  "        rebuild_applies = raw_rule == \"applies\"",
  "    else:",
  "        raise RuntimeError(f\"invalid rebuild_rule in eval_spec.json: {raw_rule!r}\")",
  "    if rebuild_applies and rebuild_count > 0 and (len(exits) < rebuild_count or any(x != 0 for x in exits[:rebuild_count])):",
  "        sys.stderr.write(\"laneb: rebuild command failed (built_nothing=rebuild_failed)\\n\")",
  "        write_reward(0)",
  "        return 0",
  "",
  "    has_report_paths = bool(spec.get(\"has_report_paths\"))",
  "    rep_m = re.search(r\"^SM_REPORTS deleted=(\\d+) kept=(\\d+) refused=(\\d+) unhidden=(\\d+) fresh=(\\d+)$\", res.stderr, re.M)",
  "    if has_report_paths:",
  "        if not rep_m:",
  "            sys.stderr.write(\"laneb: missing SM_REPORTS freshness summary\\n\")",
  "            write_reward(0)",
  "            return 0",
  "        unhidden = int(rep_m.group(4))",
  "        fresh = int(rep_m.group(5))",
  "        if unhidden > 0:",
  "            sys.stderr.write(f\"laneb: {unhidden} stale report(s) could not be hidden (stale_unhidden)\\n\")",
  "            write_reward(0)",
  "            return 0",
  "        if fresh == 0:",
  "            sys.stderr.write(\"laneb: test run wrote no fresh report (no_fresh_report)\\n\")",
  "            write_reward(0)",
  "            return 0",
  "",
  "    mark = spec.get(\"print_mark\") or \"===SM_PRINT_7f3a===\"",
  "    idx = res.stdout.find(mark)",
  "    print_out = \"\" if idx < 0 else res.stdout[idx + len(mark) + 1:]",
  "    log_text = print_out if print_out.strip() else (\"\" if has_report_paths else res.stderr)",
  "    write_reward(grade_log(spec, parser_src, log_text))",
  "    return 0",
  "",
  "",
  "if __name__ == \"__main__\":",
  "    sys.exit(main())",
  "",
].join("\n");

const MULTILANG_TEST_SH = [
  "#!/bin/bash",
  "set -u",
  "mkdir -p /logs/verifier",
  "if command -v python3 >/dev/null 2>&1; then",
  "  exec python3 /tests/grade.py",
  "elif [ -x /root/.local/bin/uv ]; then",
  "  exec /root/.local/bin/uv run --no-project python3 /tests/grade.py",
  "else",
  "  echo \"laneb: no python3 or uv found in verifier image\" >&2",
  "  exit 1",
  "fi",
  "",
].join("\n");

const MULTILANG_SOLVE_SH = [
  "#!/bin/bash",
  "set -euo pipefail",
  "REPO_DIR=\"\"",
  "if [ -f /etc/laneb-repo-dir ]; then",
  "  cand=\"$(cat /etc/laneb-repo-dir)\"",
  "  if [ -n \"$cand\" ] && [ -d \"$cand/.git\" ]; then REPO_DIR=\"$cand\"; fi",
  "fi",
  "if [ -z \"$REPO_DIR\" ]; then",
  "  for d in \"$(pwd)\" /testbed /testbed/repo; do",
  "    if [ -d \"$d/.git\" ]; then REPO_DIR=\"$d\"; break; fi",
  "  done",
  "fi",
  "if [ -z \"$REPO_DIR\" ]; then echo \"laneb: no git repo found for oracle\" >&2; exit 1; fi",
  "cd \"$REPO_DIR\"",
  "git apply --binary --whitespace=nowarn \"$(dirname \"$0\")/fix.patch\"",
  "mkdir -p /logs/artifacts",
  "git add -A",
  "git diff --cached --binary HEAD > /logs/artifacts/model.patch",
  "",
].join("\n");

function safeUnitRelPath(p: string): boolean {
  return Boolean(p) && !p.startsWith("/") && !p.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

function safeContainerPath(p: unknown): string {
  if (p === undefined || p === null || p === "") return "";
  if (typeof p !== "string" || !p.startsWith("/") || /[\r\n\0'"]/.test(p)) throw new Error(`invalid container path ${JSON.stringify(p)}`);
  return p;
}

function dockerWorkdir(dockerfile: string): string {
  let wd = "";
  for (const raw of dockerfile.split("\n")) {
    const m = /^\s*WORKDIR\s+(\S+)/i.exec(raw);
    if (m?.[1]?.startsWith("/")) wd = safeContainerPath(m[1]);
  }
  return wd || "/testbed";
}

function rewriteTaskSetupWorkdir(runtimeCopy: string, repoDir: string): string {
  if (!repoDir || repoDir === "/testbed") return runtimeCopy;
  return runtimeCopy.replace(/^WORKDIR \/testbed\s*$/gm, `WORKDIR ${repoDir}`);
}

function rewriteRunScriptRepoVar(script: string, repoDir: string): string {
  const sq = "'" + repoDir.replace(/'/g, "'\\''") + "'";
  const target = "SM_REPO=" + sq;
  const idx = script.indexOf(target);
  if (idx < 0) return script;
  return script.slice(0, idx) + `SM_REPO="\${LANEB_REPO_DIR:-${repoDir}}"` + script.slice(idx + target.length);
}

/** Canonical model-agnostic sha256 digest of a materialized MultiLang task instruction, pinned base Dockerfile,
 *  and grading specification (instruction.md, task.toml, and every file under tests/, including tests/Dockerfile
 *  which embeds the task's pinned FROM and setup lines without model-specific runtimeStages/runtimeCopy/TASK_SETUP).
 *  Identical across Opus, Sol, and Neon for the same task across both sm-unit.v1 and Harbor layouts. */
export function multiLangPayloadDigest(dest: string): string {
  const files: string[] = [];
  for (const top of ["instruction.md", "task.toml"]) {
    const p = join(dest, top);
    if (existsSync(p)) files.push(top);
  }
  const testsRoot = join(dest, "tests");
  if (existsSync(testsRoot)) {
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(relative(dest, p));
      }
    };
    walk(testsRoot);
  }
  const h = createHash("sha256");
  for (const rel of files.sort()) {
    const fh = createHash("sha256").update(readFileSync(join(dest, rel))).digest("hex");
    h.update(`${rel}\0${fh}\n`);
  }
  return "sha256:" + h.digest("hex");
}

/** Materializes one audited SWE-bench-Live/MultiLang task (from either an sm-unit.v1 directory or a Harbor task
 *  directory) into a Lane B separate-verifier task directory, pinning both agent and verifier images to o-frame.json
 *  linux/amd64 manifest digests, reusing statemachines report-freshness grading and split-Rust test patches, and
 *  verifying expectedPayloadDigest when provided. */
export function materializeMultiLang(
  root: string,
  task: MultiLangPoolTask,
  dest: string,
  opts: { runtimeStages: string; runtimeCopy: string; network: "allowlist" | "public"; expectedPayloadDigest?: string },
) {
  if (!/^sha256:[0-9a-f]{64}$/.test(task.digest)) throw new Error(`${task.id}: digest ${task.digest} is not a sha256 digest`);
  if (opts.expectedPayloadDigest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(opts.expectedPayloadDigest)) {
    throw new Error(`${task.id}: expectedPayloadDigest ${JSON.stringify(opts.expectedPayloadDigest)} is not a sha256 digest`);
  }
  const src = join(root, task.id);
  if (!existsSync(src)) throw new Error(`${task.id}: MultiLang task source directory does not exist at ${src}`);

  if (existsSync(join(src, "unit.json"))) {
    const unit = JSON.parse(readFileSync(join(src, "unit.json"), "utf8")) as Partial<SmUnit>;
    if (unit.schema !== "sm-unit.v1") throw new Error(`${task.id}: unit.json schema is ${JSON.stringify(unit.schema)}, not sm-unit.v1`);
    if (unit.id !== task.id) throw new Error(`${task.id}: unit.json id is ${JSON.stringify(unit.id)}, not ${task.id}`);
    if (unit.source !== "live-multilang") throw new Error(`${task.id}: unit.json source is ${JSON.stringify(unit.source)}, not live-multilang`);
    if (unit.revision !== MULTILANG_DATASET_REVISION) throw new Error(`${task.id}: unit.json revision ${JSON.stringify(unit.revision)} differs from o-frame.json ${MULTILANG_DATASET_REVISION}`);
    if (unit.repo !== task.repo) throw new Error(`${task.id}: unit.json repo ${JSON.stringify(unit.repo)} differs from o-frame.json ${task.repo}`);
    if (unit.lang !== task.language) throw new Error(`${task.id}: unit.json lang ${JSON.stringify(unit.lang)} differs from o-frame.json ${task.language}`);
    if (!unit.base_commit || !/^[0-9a-f]{40}$/.test(unit.base_commit)) throw new Error(`${task.id}: unit.json base_commit ${JSON.stringify(unit.base_commit)} is not a 40-hex commit sha`);

    const fileDigests = unit.files ?? {};
    const required = [...SM_REQUIRED_FILES, ...(unit.split?.in_source_tests ? ["fix-source.patch", "fix-tests.patch"] : [])];
    const keys = [...new Set([...required, ...Object.keys(fileDigests)])];
    for (const rel of keys) {
      if (!safeUnitRelPath(rel)) throw new Error(`${task.id}: unit.json names unsafe relative path ${JSON.stringify(rel)}`);
      const want = fileDigests[rel];
      if (!want) throw new Error(`${task.id}: unit.json files is missing required entry ${rel}`);
      const p = join(src, rel);
      if (!existsSync(p)) throw new Error(`${task.id}: missing payload file ${rel}`);
      const got = createHash("sha256").update(readFileSync(p)).digest("hex");
      if (got !== want) throw new Error(`${task.id}: ${rel} sha256 ${got} differs from unit.json ${want}`);
    }
    if (unit.parser_sha256 && unit.parser_sha256 !== fileDigests["parser.py"]) throw new Error(`${task.id}: unit.json parser_sha256 differs from files['parser.py']`);
    if (unit.fix?.sha256 && unit.fix.sha256 !== fileDigests["fix.patch"]) throw new Error(`${task.id}: unit.json fix.sha256 differs from files['fix.patch']`);
    if (unit.test_patch?.sha256 && unit.test_patch.sha256 !== fileDigests["test.patch"]) throw new Error(`${task.id}: unit.json test_patch.sha256 differs from files['test.patch']`);

    const imageRef = unit.image?.ref ?? "";
    if (!imageRef.endsWith("@" + task.digest)) {
      throw new Error(`${task.id}: unit.json image.ref ${JSON.stringify(imageRef)} does not match o-frame.json digest ${task.digest}`);
    }
    const sourceDocker = readFileSync(join(src, "harbor", "environment", "Dockerfile"), "utf8");
    const fromImg = baseImage(sourceDocker);
    if (fromImg !== imageRef) throw new Error(`${task.id}: harbor/environment/Dockerfile FROM ${fromImg} differs from unit.json ${imageRef}`);
    const rebuildCmds = unit.commands?.rebuild ?? [];
    const testCmds = unit.commands?.test ?? [];
    const printCmds = unit.commands?.print ?? [];
    let f2p: string[];
    let rebuildRule: "applies" | "exempt" = "applies";
    if (unit.oracle !== null && unit.oracle !== undefined) {
      if (unit.oracle.verdict !== "kept" || unit.oracle.f2p_ok === false) {
        throw new Error(`${task.id}: unit.json oracle verdict is ${JSON.stringify(unit.oracle.verdict)} (f2p_ok=${JSON.stringify(unit.oracle.f2p_ok)}); refusing rejected unit`);
      }
      if (!Array.isArray(unit.oracle.f2p) || unit.oracle.f2p.length === 0) {
        throw new Error(`${task.id}: unit.json oracle has an empty f2p set; refusing unit instead of falling back to dataset tests.f2p`);
      }
      f2p = unit.oracle.f2p;
      const rawRule = unit.oracle.rebuild_rule as unknown;
      if (rawRule !== undefined && rawRule !== null) {
        if (typeof rawRule !== "object" || typeof (rawRule as { applies?: unknown }).applies !== "boolean") {
          throw new Error(`${task.id}: unit.json oracle.rebuild_rule must be { applies: boolean }, got ${JSON.stringify(rawRule)}`);
        }
        rebuildRule = (rawRule as { applies: boolean }).applies ? "applies" : "exempt";
      }
    } else {
      f2p = unit.tests?.f2p ?? [];
    }
    if (!Array.isArray(testCmds) || !testCmds.length) throw new Error(`${task.id}: unit.json commands.test is empty`);
    if (!Array.isArray(f2p) || !f2p.length) throw new Error(`${task.id}: unit.json tests.f2p is empty`);
    const repoDir = safeContainerPath(unit.repo_dir) || dockerWorkdir(sourceDocker);
    const workDir = safeContainerPath(unit.work_dir) || repoDir;
    const hasSplitTests = Boolean(fileDigests["fix-tests.patch"]);
    const oracleFixSrc = fileDigests["fix-source.patch"] ? "fix-source.patch" : "fix.patch";

    const originalToml = readFileSync(join(src, "harbor", "task.toml"), "utf8");
    const agentTimeoutSec = tomlNumber(originalToml, "agent", "timeout_sec") ?? 5400;
    const verifierTimeoutSec = tomlNumber(originalToml, "verifier", "timeout_sec") ?? 900;
    const resources: Resources = {
      cpus: tomlNumber(originalToml, "environment", "cpus") ?? MULTILANG_RESOURCES.cpus,
      memory: tomlString(originalToml, "environment", "memory") ?? MULTILANG_RESOURCES.memory,
      storage: tomlString(originalToml, "environment", "storage") ?? MULTILANG_RESOURCES.storage,
    };
    const extraDockerLines = sourceDocker.split("\n").filter((l) => l.trim() && !/^FROM\s/i.test(l.trim()));
    const agentRuntimeCopy = rewriteTaskSetupWorkdir(opts.runtimeCopy, repoDir);
    const repoMarkerLines = `ENV LANEB_REPO_DIR=${repoDir}\nRUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir\n`;

    const cmds = { rebuild: rebuildCmds, test: testCmds, print: printCmds };
    const reportReading = printReading(cmds);
    const evalScript = rewriteRunScriptRepoVar(runScript(cmds, repoDir, workDir), repoDir);

    if (existsSync(dest)) rmSync(dest, { recursive: true });
    mkdirSync(join(dest, "environment"), { recursive: true });
    mkdirSync(join(dest, "tests"), { recursive: true });
    mkdirSync(join(dest, "solution"), { recursive: true });
    cpSync(join(src, "harbor", "instruction.md"), join(dest, "instruction.md"));
    cpSync(join(src, oracleFixSrc), join(dest, "solution", "fix.patch"));
    writeFileSync(join(dest, "solution", "solve.sh"), MULTILANG_SOLVE_SH, { mode: 0o755 });
    writeFileSync(
      join(dest, "environment", "Dockerfile"),
      opts.runtimeStages + "\n" + sourceDocker.trimEnd() + "\n\n" + agentRuntimeCopy.trimEnd() + "\n" + repoMarkerLines,
    );
    cpSync(join(src, "test.patch"), join(dest, "tests", "test.patch"));
    if (hasSplitTests) cpSync(join(src, "fix-tests.patch"), join(dest, "tests", "fix-tests.patch"));
    cpSync(join(src, "parser.py"), join(dest, "tests", "parser.py"));
    writeFileSync(join(dest, "tests", "run_eval.sh"), evalScript, { mode: 0o755 });
    writeFileSync(
      join(dest, "tests", "eval_spec.json"),
      JSON.stringify({
        id: task.id,
        dataset: MULTILANG_DATASET,
        revision: MULTILANG_DATASET_REVISION,
        language: task.language,
        repo: task.repo,
        repo_dir: repoDir,
        work_dir: workDir,
        rebuild_count: rebuildCmds.length,
        rebuild_rule: rebuildRule,
        has_report_paths: reportReading.paths.length > 0,
        print_mark: PRINT_MARK,
        split_in_source_tests: hasSplitTests,
        rebuild: rebuildCmds,
        test: testCmds,
        print: printCmds,
        f2p,
        p2p: unit.tests?.p2p ?? [],
      }, null, 2) + "\n",
    );
    writeFileSync(join(dest, "tests", "grade.py"), MULTILANG_GRADE_PY, { mode: 0o755 });
    writeFileSync(join(dest, "tests", "test.sh"), MULTILANG_TEST_SH, { mode: 0o755 });
    const copyList = ["test.sh", "run_eval.sh", "eval_spec.json", "grade.py", "parser.py", "test.patch", ...(hasSplitTests ? ["fix-tests.patch"] : [])].join(" ");
    writeFileSync(
      join(dest, "tests", "Dockerfile"),
      [
        `FROM ${imageRef}`,
        ...extraDockerLines,
        `WORKDIR ${repoDir}`,
        `ENV LANEB_REPO_DIR=${repoDir}`,
        `RUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir`,
        "RUN command -v python3 >/dev/null 2>&1 || curl -LsSf https://astral.sh/uv/0.7.13/install.sh | sh",
        "RUN mkdir -p /logs /tests",
        `COPY ${copyList} /tests/`,
        "RUN chmod +x /tests/test.sh /tests/run_eval.sh",
        "",
      ].join("\n"),
    );
    writeFileSync(join(dest, "task.toml"), taskToml(agentTimeoutSec, verifierTimeoutSec, opts.network, originalToml, { label: MULTILANG_SOURCE_LABEL, resources }));
    const payloadDigest = multiLangPayloadDigest(dest);
    if (opts.expectedPayloadDigest && payloadDigest !== opts.expectedPayloadDigest) {
      throw new Error(`${task.id}: canonical payload digest ${payloadDigest} differs from pinned ${opts.expectedPayloadDigest}`);
    }
    return { image: imageRef, language: task.language, repoDir, payloadDigest, sourceDigest: treeDigest(src), digest: treeDigest(dest) };
  }

  if (existsSync(join(src, "task.toml")) && existsSync(join(src, "tests", "test.sh")) && existsSync(join(src, "environment", "Dockerfile"))) {
    const originalToml = readFileSync(join(src, "task.toml"), "utf8");
    const agentTimeoutSec = tomlNumber(originalToml, "agent", "timeout_sec") ?? 5400;
    const verifierTimeoutSec = tomlNumber(originalToml, "verifier", "timeout_sec") ?? 900;
    const resources: Resources = {
      cpus: tomlNumber(originalToml, "environment", "cpus") ?? MULTILANG_RESOURCES.cpus,
      memory: tomlString(originalToml, "environment", "memory") ?? MULTILANG_RESOURCES.memory,
      storage: tomlString(originalToml, "environment", "storage") ?? MULTILANG_RESOURCES.storage,
    };
    const docker = readFileSync(join(src, "environment", "Dockerfile"), "utf8");
    const repoDir = dockerWorkdir(docker);
    const fromImg = baseImage(docker);
    let pinnedImage: string;
    if (fromImg.includes("@")) {
      if (!fromImg.endsWith("@" + task.digest)) {
        throw new Error(`${task.id}: environment/Dockerfile FROM ${fromImg} does not match o-frame.json digest ${task.digest}`);
      }
      pinnedImage = fromImg;
    } else {
      pinnedImage = `${fromImg.replace(/:[^:/]+$/, "")}@${task.digest}`;
    }
    const verifierSetup = [
      ...docker.split("\n").filter((l) => l.trim() && !/^FROM\s/i.test(l.trim())),
      `ENV LANEB_REPO_DIR=${repoDir}`,
      `RUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir`,
    ];
    const agentRuntimeCopy = rewriteTaskSetupWorkdir(opts.runtimeCopy, repoDir)
      + `\nENV LANEB_REPO_DIR=${repoDir}\nRUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir\n`;
    const res = materialize(src, dest, {
      ...opts,
      runtimeCopy: agentRuntimeCopy,
      agentTimeoutSec,
      verifierTimeoutSec,
      image: pinnedImage,
      source: { label: MULTILANG_SOURCE_LABEL, resources },
      verifierSetup,
      repoDir,
    });
    const payloadDigest = multiLangPayloadDigest(dest);
    if (opts.expectedPayloadDigest && payloadDigest !== opts.expectedPayloadDigest) {
      throw new Error(`${task.id}: canonical payload digest ${payloadDigest} differs from pinned ${opts.expectedPayloadDigest}`);
    }
    return { ...res, language: task.language, repoDir, payloadDigest };
  }

  throw new Error(`${task.id}: ${src} is neither an sm-unit.v1 directory (unit.json) nor a Harbor task directory (task.toml + environment/Dockerfile + tests/test.sh)`);
}

if (import.meta.main) {
  const [kind, srcRoot, destRoot, idsCsv, network = "allowlist"] = Bun.argv.slice(2);
  const here = import.meta.dir;
  const runtimeStages = readFileSync(join(here, "runtime-stages.Dockerfile"), "utf8");
  const runtimeCopy = readFileSync(join(here, "runtime-copy.Dockerfile"), "utf8");
  const net = network as "allowlist" | "public";
  const out: Record<string, unknown> = {};
  for (const id of idsCsv.split(",").filter(Boolean)) {
    out[id] = kind === "tb2"
      ? materializeTb2(join(srcRoot, id), join(destRoot, id), { runtimeStages, runtimeCopy, network: net })
      : materialize(join(srcRoot, id), join(destRoot, id), { runtimeStages, runtimeCopy, agentTimeoutSec: Number(process.env.AGENT_TIMEOUT_SEC ?? 2400), verifierTimeoutSec: 1800, network: net });
  }
  console.log(JSON.stringify(out, null, 2));
}
