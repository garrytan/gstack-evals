// Copyright (c) 2026 Garry Tan. MIT License.
// Steps 2 and 3 of a week (lanes/weekly-stable/README.md): each gstack arm's manifest and checks, and the contamination search
// for the task ids in every built gstack tree. The manifests are written per week to a gitignored folder
// (quick/laneb/arms/manifests/weekly) and copied into the run record; none's manifest is B1's byte for byte. Sol's Codex arms
// (pre-run change 6) take cx- labels: cx-candidate and cx-stable from build-codex.sh, and cx-none's manifest B2's byte for byte.
// Gemini 4 Neon runs in Claude Code through OpenRouter (google-vertex/global) and shares the Claude Code arm manifests and tars.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { manifest } from "../../quick/laneb/arms/tree.ts";
import { normalizePromptInput, skillsListed } from "../codex-hooks/r/arms.ts";
import { TAR_ARGS } from "../delivery-route/arms.ts";
import { settingsHooks } from "../delivery-route/b1d.ts";
import { sha256 } from "../delivery-route/pins.ts";
import { armNamesOf, CLAUDE_CODE, CODEX, CX_NONE_TAR_SHA256, GSTACK, GSTACK_ARMS, isCodexModel, labelOf, NONE_TAR_SHA256, REPO, specOf, tarNameOf, WEEKLY, WEEKLY_ARM_NAMES, type GstackArm, type ModelKey, type WeeklyArm } from "./pins.ts";

const pinErr = (m: string): never => { throw new Error("E_WEEKLY_PIN " + m); };
export const ARMS_DIR = () => process.env[WEEKLY.armsDirEnv] ?? join(process.env.HOME ?? "", ".capy/work/weekly/arms");
export const manifestDir = () => join(REPO, "quick/laneb", WEEKLY.armManifests);
export const B1_NONE = () => join(REPO, "quick/laneb/arms/manifests/b1/none.json");
export const B2_CX_NONE = () => join(REPO, "quick/laneb/arms/manifests/b2/cx-none.json");
export const MARKERS = [".activated", ".completeness-intro-seen", ".feature-prompted-model-overlay", ".first-loop-tip-shown", ".proactive-prompted", ".telemetry-prompted"];
/** Seeded gstack config keys for every weekly gstack arm, including eval-subject immunity (auto_escalate: off). */
export const WEEKLY_SEED = { update_check: "false", routing_declined: "true", telemetry: "off", auto_escalate: "off" } as const;
export type SkillSwitch = "on" | "off";
const gitDir = (tree: string) => join(tree, ".claude/skills/gstack/.git");
const git = (tree: string, args: string[]) => spawnSync("git", ["--git-dir", gitDir(tree), ...args], { encoding: "utf8" });

export type FetchPin = { arm: string; repo: string; sha: string; head: string; version: string; rev_list_all: number; remotes: number; method: string; git_archive_sha256: string };
export const readTsv = (f: string) => Object.fromEntries(readFileSync(f, "utf8").trim().split("\n").map((l) => l.split("\t")));

/** What a built gstack tree must hold: the checkout at the arm's sha with one commit, no remote and no FETCH_HEAD; gstack's own
 *  hook registrations (any, as shipped); the seeded user; update checks off, routing declined, and auto_escalate off;
 *  telemetry off as the tree's gstack-config reads it. */
export function treeProblems(tree: string, sha: string, config: Record<string, string>): string[] {
  const p: string[] = [];
  const head = git(tree, ["rev-parse", "HEAD"]).stdout.trim(), count = git(tree, ["rev-list", "--all", "--count"]).stdout.trim(), remotes = git(tree, ["remote"]).stdout.trim();
  if (head !== sha) p.push("the gstack checkout is at " + (head || "nothing") + ", not " + sha);
  if (count !== "1") p.push("the gstack checkout holds " + (count || "no") + " commits, not 1");
  if (remotes) p.push("the gstack checkout has a remote (" + remotes.split("\n").join(", ") + ")");
  if (existsSync(join(gitDir(tree), "FETCH_HEAD"))) p.push("the gstack checkout keeps a FETCH_HEAD");
  if (!existsSync(join(tree, ".claude/settings.json"))) p.push("no .claude/settings.json");
  else if (!settingsHooks(tree).length) p.push("settings.json registers no gstack hook");
  const cfg = existsSync(join(tree, ".gstack/config.yaml")) ? readFileSync(join(tree, ".gstack/config.yaml"), "utf8") : "";
  for (const l of ["update_check: false", "routing_declined: true", "auto_escalate: off"]) if (!new RegExp("^" + l + "$", "m").test(cfg)) p.push(".gstack/config.yaml does not set " + l);
  for (const m of MARKERS) if (!existsSync(join(tree, ".gstack", m))) p.push("the seeded user's marker .gstack/" + m + " is missing");
  if (config.telemetry !== "off") p.push("gstack-config reads telemetry " + JSON.stringify(config.telemetry) + ", not off");
  if (config.auto_escalate && config.auto_escalate !== "off") p.push("gstack-config reads auto_escalate " + JSON.stringify(config.auto_escalate) + ", not off");
  return p;
}

export function armManifestOf(out: string, a: GstackArm, sha: string) {
  const tree = join(out, "trees", a), fetch = JSON.parse(readFileSync(join(out, a + ".fetch-pin.json"), "utf8")) as FetchPin;
  if (fetch.sha !== sha || fetch.head !== sha) pinErr(a + ".fetch-pin.json is not " + sha);
  const config = readTsv(join(out, a + ".gstack-config.tsv"));
  const meta = {
    claude_code: "opus " + CLAUDE_CODE.opus + ", neon " + CLAUDE_CODE.neon, typed: false, spec: specOf("opus", a), tar_gz_sha256: sha256(readFileSync(join(out, a + ".tar.gz"))),
    gstack: { repo: GSTACK.repo, sha, version: fetch.version, setup: GSTACK.setup, git_archive_sha256: fetch.git_archive_sha256, fetch: fetch.method, rev_list_all: fetch.rev_list_all, remotes: fetch.remotes },
    update_check: "false", routing_declined: "true", auto_escalate: "off", onboarding_markers: MARKERS.map((m) => ".gstack/" + m).join(" "), gstack_config: config,
    loadout_lock_sha256: sha256(readFileSync(join(out, a + ".loadout.lock.json"))), hooks: settingsHooks(tree),
    tar_command: "tar " + TAR_ARGS.join(" ") + " -cf <arm>.tar .claude .gstack (in quick/laneb/arms/Dockerfile's builder image)",
  };
  return manifest(a, tree, join(out, a + ".tar"), meta);
}

/** What a built Codex home must hold (pre-run change 6): ~/gstack at the arm's sha with one commit, no remote and no
 *  FETCH_HEAD; gstack's Codex skill and hook registrations in ~/.codex (any, as shipped); the seeded user; update checks off,
 *  routing declined, and auto_escalate off; telemetry off as the tree's gstack-config reads it; and Codex's start
 *  capture listing gstack. */
export function codexTreeProblems(tree: string, sha: string, switches: Record<string, string>, listed: string[]): string[] {
  const p: string[] = [], g = (args: string[]) => spawnSync("git", ["--git-dir", join(tree, "gstack/.git"), ...args], { encoding: "utf8" });
  const head = g(["rev-parse", "HEAD"]).stdout.trim(), count = g(["rev-list", "--all", "--count"]).stdout.trim(), remotes = g(["remote"]).stdout.trim();
  if (head !== sha) p.push("the gstack checkout is at " + (head || "nothing") + ", not " + sha);
  if (count !== "1") p.push("the gstack checkout holds " + (count || "no") + " commits, not 1");
  if (remotes) p.push("the gstack checkout has a remote (" + remotes.split("\n").join(", ") + ")");
  if (existsSync(join(tree, "gstack/.git/FETCH_HEAD"))) p.push("the gstack checkout keeps a FETCH_HEAD");
  if (!existsSync(join(tree, ".codex/skills/gstack/SKILL.md"))) p.push("no .codex/skills/gstack/SKILL.md");
  const hooks = existsSync(join(tree, ".codex/hooks.json")) ? readFileSync(join(tree, ".codex/hooks.json"), "utf8") : "";
  if (!hooks) p.push("no .codex/hooks.json");
  else if (!hooks.includes("gstack")) p.push(".codex/hooks.json registers no gstack hook");
  const cfg = existsSync(join(tree, ".gstack/config.yaml")) ? readFileSync(join(tree, ".gstack/config.yaml"), "utf8") : "";
  for (const l of ["update_check: false", "routing_declined: true", "auto_escalate: off"]) if (!new RegExp("^" + l + "$", "m").test(cfg)) p.push(".gstack/config.yaml does not set " + l);
  for (const m of MARKERS) if (!existsSync(join(tree, ".gstack", m))) p.push("the seeded user's marker .gstack/" + m + " is missing");
  if (switches.telemetry !== "off") p.push("gstack-config reads telemetry " + JSON.stringify(switches.telemetry) + ", not off");
  if (switches.auto_escalate && switches.auto_escalate !== "off") p.push("gstack-config reads auto_escalate " + JSON.stringify(switches.auto_escalate) + ", not off");
  if (!listed.includes("gstack")) p.push("Codex's start capture does not list the gstack skill");
  return p;
}

/** A Codex gstack arm's manifest from build-codex.sh's outputs (B2's Codex manifest shape, at the week's sha). */
export function codexManifestOf(out: string, a: GstackArm, sha: string) {
  const label = labelOf("sol", a), f = (ext: string) => join(out, label + ext), fetch = JSON.parse(readFileSync(f(".fetch-pin.json"), "utf8")) as FetchPin;
  if (fetch.sha !== sha || fetch.head !== sha) pinErr(label + ".fetch-pin.json is not " + sha);
  const list = readFileSync(f(".files.tsv"), "utf8"), pi = readFileSync(f(".prompt-input.json"), "utf8"), rows = list.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const astraPiPath = f(".astra-prompt-input.json");
  const astraPi = existsSync(astraPiPath) ? readFileSync(astraPiPath, "utf8") : null;
  return {
    arm: label, base_arm: a, host: "codex", cli: "codex-cli " + CODEX.version, spec: specOf("sol", a), typed: false, session_kind: "unattended", hook_trust: true,
    gstack: { repo: GSTACK.repo, sha, version: fetch.version, setup: GSTACK.codexSetup, git_archive_sha256: fetch.git_archive_sha256, fetch: fetch.method, rev_list_all: fetch.rev_list_all, remotes: fetch.remotes },
    switches: readTsv(f(".switches.tsv")), update_check: "false", routing_declined: "true", auto_escalate: "off", onboarding_markers: MARKERS.map((m) => ".gstack/" + m).join(" "),
    tar_command: "tar " + TAR_ARGS.join(" ") + " -cf <arm>.tar gstack .codex .gstack (in lanes/weekly-stable/codex.Dockerfile's build stage)",
    tar: { file: label + ".tar", bytes: statSync(f(".tar")).size, sha256: sha256File(f(".tar")) }, tar_gz_sha256: sha256(readFileSync(f(".tar.gz"))),
    tree: { files: rows.filter((r) => r[0] === "f").length, symlinks: rows.filter((r) => r[0] === "l").length, dirs: rows.filter((r) => r[0] === "d").length, digest: sha256(list) },
    inventory_sha256: sha256(list),
    prompt_input: { sha256: sha256(normalizePromptInput(pi)), skills: skillsListed(pi).skills, prove_it_line: null, agents_md: false },
    ...(astraPi !== null ? { astra_prompt_input: { sha256: sha256(normalizePromptInput(astraPi)), skills: skillsListed(astraPi).skills, prove_it_line: null, agents_md: false } } : {}),
  };
}
const sha256File = (p: string) => (spawnSync("sha256sum", [p], { encoding: "utf8" }).stdout ?? "").split(" ")[0] ?? "";

/** Reads the built arm manifest's recorded skill_routing switch ("on" | "off") for a model's gstack arm, or null if absent. */
export function armSkillRoutingOf(model: ModelKey, arm: GstackArm, manifests = manifestDir()): SkillSwitch | null {
  const path = join(manifests, tarNameOf(model, arm) + ".json");
  if (!existsSync(path)) return null;
  try {
    const m = JSON.parse(readFileSync(path, "utf8"));
    const raw = m?.switches?.skill_routing ?? m?.gstack_config?.skill_routing;
    return raw === "on" || raw === "off" ? raw : null;
  } catch {
    return null;
  }
}

/** Recorded skill_routing switches for both gstack arms of a model, from this week's manifests. */
export function skillRoutingOf(model: ModelKey, manifests = manifestDir()): Record<GstackArm, SkillSwitch | null> {
  return {
    candidate: armSkillRoutingOf(model, "candidate", manifests),
    stable: armSkillRoutingOf(model, "stable", manifests),
  };
}

/** Writes every arm's manifest for a model. Opus and Neon share Claude Code's manifests (none copied from B1, gstack arms
 *  from their built trees). Sol: cx-none copied from B2, cx-candidate and cx-stable from build-codex.sh's outputs. */
export const gstackArmsOf = (model: ModelKey): readonly GstackArm[] =>
  armNamesOf(model).filter((a): a is GstackArm => a !== "none");

export function writeManifests(out: string, shas: Record<GstackArm, string>, model: ModelKey = "opus"): string[] {
  mkdirSync(manifestDir(), { recursive: true });
  if (isCodexModel(model)) {
    cpSync(B2_CX_NONE(), join(manifestDir(), "cx-none.json"));
    return gstackArmsOf(model).map((a) => {
      const m = codexManifestOf(out, a, shas[a]);
      writeFileSync(join(manifestDir(), m.arm + ".json"), JSON.stringify(m, null, 2) + "\n");
      return m.arm + " manifest: gstack " + shas[a].slice(0, 12) + ", files " + m.tree.files + ", tar " + m.tar.sha256;
    });
  }
  cpSync(B1_NONE(), join(manifestDir(), "none.json"));
  return GSTACK_ARMS.map((a) => {
    const m = armManifestOf(out, a, shas[a]);
    writeFileSync(join(manifestDir(), a + ".json"), JSON.stringify({ ...m.summary, inventory_sha256: sha256(m.list) }, null, 2) + "\n");
    writeFileSync(join(out, a + ".files.tsv"), m.list);
    return a + " manifest: gstack " + shas[a].slice(0, 12) + ", files " + m.summary.tree.files + ", tar " + m.summary.tar.sha256;
  });
}

/** An archive's unpacked sha256, with an error unless gzip exited 0 (pre-run change 4 section 9): a digest that matches after
 *  gzip reported a fault does not pass. */
export function gunzipSha(gz: string): { sha256: string; error: string | null } {
  const r = spawnSync("bash", ["-c", 'gzip -dc "$1" 2>/dev/null | sha256sum; exit "${PIPESTATUS[0]}"', "bash", gz], { encoding: "utf8" });
  return { sha256: (r.stdout ?? "").split(" ")[0] ?? "", error: r.status === 0 ? null : "gzip exited " + r.status + " unpacking it" };
}
/** The no-gstack archive the run stages (prepare-run.ts: <name>.tar.gz unpacked, else <name>.tar) against the pinned tar. */
export function noneArchiveProblem(dir: string, want: string = NONE_TAR_SHA256, name = "none"): string | null {
  const gz = join(dir, name + ".tar.gz"), tar = join(dir, name + ".tar");
  if (existsSync(gz)) { const g = gunzipSha(gz); return g.sha256 !== want ? gz + " unpacks to sha256 " + g.sha256 + ", not the pinned " + want : g.error ? gz + ": " + g.error : null; }
  if (existsSync(tar)) { const got = sha256(readFileSync(tar)); return got === want ? null : tar + " has sha256 " + got + ", not the pinned " + want; }
  return "no " + name + ".tar.gz or " + name + ".tar in " + dir + " for the no-gstack arm";
}
/** Sol's arms (pre-run change 6): cx-none's manifest B2's byte for byte at B2's tar digest, and its archive at that digest;
 *  each Codex gstack arm's tar.gz unpacking to its manifest's tar, at the week's sha, with its home's checks passing. */
function codexArmsCheck(out: string, shas: Record<GstackArm, string>, model: "sol" | "astra" = "sol"): { pass: boolean; lines: string[] } {
  const lines: string[] = [], problems: string[] = [], m = (l: string) => join(manifestDir(), l + ".json");
  if (!existsSync(m("cx-none")) || !readFileSync(m("cx-none")).equals(readFileSync(B2_CX_NONE()))) problems.push(WEEKLY.armManifests + "/cx-none.json is not arms/manifests/b2/cx-none.json byte for byte");
  else if (JSON.parse(readFileSync(m("cx-none"), "utf8")).tar?.sha256 !== CX_NONE_TAR_SHA256) problems.push("cx-none's manifest does not pin B2's tar " + CX_NONE_TAR_SHA256);
  else lines.push("cx-none: B2's manifest byte for byte, tar " + CX_NONE_TAR_SHA256);
  const none = noneArchiveProblem(out, CX_NONE_TAR_SHA256, "cx-none");
  if (none) problems.push("cx-none: " + none);
  else lines.push("cx-none: the archive the run stages unpacks to tar " + CX_NONE_TAR_SHA256);
  const requiredArms = gstackArmsOf(model);
  for (const a of requiredArms) {
    const l = labelOf("sol", a);
    if (!existsSync(m(l))) { problems.push("no manifest " + m(l)); continue; }
    const want = JSON.parse(readFileSync(m(l), "utf8")), gz = join(out, l + ".tar.gz");
    if (want.spec !== specOf("sol", a)) problems.push(l + ": the manifest's spec is not " + specOf("sol", a));
    if (want.gstack?.sha !== shas[a]) problems.push(l + ": the manifest pins gstack " + want.gstack?.sha + ", not this week's " + shas[a]);
    const g = existsSync(gz) ? gunzipSha(gz) : null, got = g?.sha256 ?? "missing";
    if (got !== want.tar?.sha256) problems.push(l + ": " + gz + " unpacks to sha256 " + got + ", not the manifest's " + want.tar?.sha256);
    else if (g?.error) problems.push(l + ": " + gz + ": " + g.error);
    else if (sha256(readFileSync(gz)) !== want.tar_gz_sha256) problems.push(l + ": the tar.gz is not the manifest's tar_gz_sha256");
    else lines.push(l + ": tar.gz " + want.tar_gz_sha256 + " unpacks to the manifest's tar " + want.tar.sha256);
    const tree = join(out, "trees", l);
    if (!existsSync(tree)) { problems.push(l + ": no tree at " + tree); continue; }
    const promptRec = model === "astra" ? want.astra_prompt_input : want.prompt_input;
    if (model === "astra" && !promptRec?.sha256) problems.push(l + ": manifest is missing astra_prompt_input capture for gpt-6.3-astra");
    const p = codexTreeProblems(tree, shas[a], readTsv(join(out, l + ".switches.tsv")), promptRec?.skills ?? []);
    problems.push(...p.map((x) => l + ": " + x));
    if (!p.length && (model !== "astra" || promptRec?.sha256)) lines.push(l + ": gstack " + shas[a].slice(0, 12) + " (" + want.gstack.version + "), one commit, no remote, Codex " + CODEX.version + " lists " + (promptRec?.skills?.length ?? 0) + " skills, the seeded user, telemetry off, auto_escalate off, skill_routing " + want.switches.skill_routing);
  }
  if (requiredArms.includes("stable") && shas.candidate === shas.stable) problems.push("candidate and stable are the same sha " + shas.stable);
  for (const p of problems) lines.push("PROBLEM " + p);
  return { pass: !problems.length, lines };
}
/** A model's arms check. Opus and Neon share Claude Code's manifests and tars (none's manifest B1's byte for byte, each
 *  gstack arm's tar.gz unpacking to its manifest's tar at the week's sha with its tree's checks passing). Sol/Astra: codexArmsCheck. */
export function armsCheck(out: string, shas: Record<GstackArm, string>, model: ModelKey = "opus"): { pass: boolean; lines: string[] } {
  if (isCodexModel(model)) return codexArmsCheck(out, shas, model);
  const lines: string[] = [], problems: string[] = [], m = (a: string) => join(manifestDir(), a + ".json");
  if (!existsSync(m("none")) || !readFileSync(m("none")).equals(readFileSync(B1_NONE()))) problems.push(WEEKLY.armManifests + "/none.json is not arms/manifests/b1/none.json byte for byte");
  else if (JSON.parse(readFileSync(m("none"), "utf8")).tar?.sha256 !== NONE_TAR_SHA256) problems.push("none's manifest does not pin B1's tar " + NONE_TAR_SHA256);
  else lines.push("none: B1's manifest byte for byte, tar " + NONE_TAR_SHA256);
  const none = noneArchiveProblem(out);
  if (none) problems.push("none: " + none);
  else lines.push("none: the archive the run stages unpacks to tar " + NONE_TAR_SHA256);
  for (const a of GSTACK_ARMS) {
    if (!existsSync(m(a))) { problems.push("no manifest " + m(a)); continue; }
    const want = JSON.parse(readFileSync(m(a), "utf8")), gz = join(out, a + ".tar.gz");
    if (want.spec !== specOf("opus", a)) problems.push(a + ": the manifest's spec is not " + specOf("opus", a));
    if (want.gstack?.sha !== shas[a]) problems.push(a + ": the manifest pins gstack " + want.gstack?.sha + ", not this week's " + shas[a]);
    const g = existsSync(gz) ? gunzipSha(gz) : null, got = g?.sha256 ?? "missing";
    if (got !== want.tar?.sha256) problems.push(a + ": " + gz + " unpacks to sha256 " + got + ", not the manifest's " + want.tar?.sha256);
    else if (g?.error) problems.push(a + ": " + gz + ": " + g.error);
    else if (sha256(readFileSync(gz)) !== want.tar_gz_sha256) problems.push(a + ": the tar.gz is not the manifest's tar_gz_sha256");
    else lines.push(a + ": tar.gz " + want.tar_gz_sha256 + " unpacks to the manifest's tar " + want.tar.sha256);
    const tree = join(out, "trees", a);
    if (!existsSync(tree)) { problems.push(a + ": no tree at " + tree); continue; }
    const p = treeProblems(tree, shas[a], readTsv(join(out, a + ".gstack-config.tsv")));
    problems.push(...p.map((x) => a + ": " + x));
    if (!p.length) lines.push(a + ": gstack " + shas[a].slice(0, 12) + " (" + want.gstack.version + "), one commit, no remote, " + want.hooks.length + " hook registrations, the seeded user, telemetry off, auto_escalate off, skill_routing " + want.gstack_config.skill_routing);
  }
  if (shas.candidate === shas.stable) problems.push("candidate and stable are the same sha " + shas.stable);
  for (const p of problems) lines.push("PROBLEM " + p);
  return { pass: !problems.length, lines };
}

// ---- The contamination search (preregistration section 6 step 3, pre-run change 1 section 10): each task id as
// owner__repo-N (case-sensitive), and owner/repo#N, owner/repo/pull/N and owner/repo/issues/N (case-insensitive), each
// followed by a non-digit or the end of the text.
export function formsOf(id: string) {
  const m = /^(.+?)__(.+)-(\d+)(?:_interface)?$/.exec(id);
  if (m) {
    const [, owner, repo, n] = m as unknown as [string, string, string, string];
    return { id, owner, repo, n, others: [owner + "/" + repo + "#" + n, owner + "/" + repo + "/pull/" + n, owner + "/" + repo + "/issues/" + n] };
  }
  if (/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)) {
    return { id, owner: "", repo: "", n: "", others: [] };
  }
  return pinErr("task id " + id + " is not owner__repo-N or a valid task slug");
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/#-]/g, "\\$&");
export const idPattern = (ids: string[]) => "(?:" + ids.map((i) => esc(i)).join("|") + ")(?![0-9])";
export const otherPattern = (ids: string[]) => {
  const all = ids.flatMap((i) => formsOf(i).others.map(esc));
  return all.length ? "(?:" + all.join("|") + ")(?![0-9])" : "";
};
/** The ids a text names, in any form. */
export function scanText(text: string, ids: string[]): string[] {
  const hit = new Set<string>(), lower = text.toLowerCase();
  for (const id of ids) {
    if (new RegExp(esc(id) + "(?![0-9])").test(text)) { hit.add(id); continue; }
    if (formsOf(id).others.some((f) => new RegExp(esc(f.toLowerCase()) + "(?![0-9])").test(lower))) hit.add(id);
  }
  return [...hit].sort();
}
/** Every file under a built tree (the gstack checkout and everything ./setup wrote), binary files read as text. */
export function contaminationSearch(tree: string, ids: string[]): { hits: Record<string, string[]>; error: string | null } {
  const hits: Record<string, string[]> = {};
  const passes: ReadonlyArray<readonly [readonly string[], string]> = [
    [["-P"], idPattern(ids)],
    ...(otherPattern(ids) ? [[["-P", "-i"], otherPattern(ids)] as const] : []),
  ];
  for (const [flags, pattern] of passes) {
    const r = spawnSync("grep", ["-r", "-a", "-o", "-H", ...flags, pattern, "."], { cwd: tree, encoding: "utf8", maxBuffer: 256 << 20 });
    if (r.status !== 0 && r.status !== 1) return { hits, error: "grep exited " + r.status + ": " + (r.stderr ?? "").trim().slice(0, 300) };
    for (const line of (r.stdout ?? "").split("\n").filter(Boolean)) {
      const at = line.lastIndexOf(":"), file = line.slice(0, at), found = scanText(line.slice(at + 1), ids);
      for (const id of found) hits[id] = [...new Set([...(hits[id] ?? []), file])].sort();
    }
  }
  return { hits, error: null };
}
/** The trees a model's gstack arms built (step 2), each searched whole: Opus and Neon share ~/.claude and ~/.gstack,
 *  Sol uses ~/gstack, ~/.codex and ~/.gstack. */
export const treesOf = (out: string, model: ModelKey) => gstackArmsOf(model).map((a) => ({ label: tarNameOf(model, a), dir: join(out, "trees", tarNameOf(model, a)) }));
/** The tar digest each of a model's arm labels ran, from this week's manifests. */
export const tarShasOf = (model: ModelKey): Record<WeeklyArm, string> => {
  const active = new Set<WeeklyArm>(armNamesOf(model));
  return Object.fromEntries(WEEKLY_ARM_NAMES.map((a) => {
    const p = join(manifestDir(), tarNameOf(model, a) + ".json");
    if (!active.has(a) && !existsSync(p)) return [a, ""];
    return [a, JSON.parse(readFileSync(p, "utf8")).tar.sha256];
  })) as Record<WeeklyArm, string>;
};
