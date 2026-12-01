// Copyright (c) 2026 Garry Tan. MIT License.
// Tier 0 targets for open workbench loops (workbench plan v2, section 3.4). A loop's arms run through its runner
// (review units or the L1 launcher), so Tier 0 checks what can be checked without a model or a VM, on the first 3 tasks of
// its dev slice (both, when it holds only 2):
// - start: the runner builds each arm's command line for the unit (the same plan compare try --dry-run prints);
// - exposure: each gstack arm's command names the skill at its sha (review units) or the arm the L1 launcher runs, the none
//   arm names no gstack sha, and the loop's exposure detector (src/workbench/arms.ts exposed) fires on a sample that holds
//   its patterns, one per line in either order, and stays quiet on an empty session; the samples come from the fake host's
//   pattern sampler (src/adapters/_fake/host.ts sampleMatch);
// - grader: a native grader reads the harness's own outcome and rejects a session with no outcome; a command grader is
//   checked against its sha256 pin first, as compare try checks it, and only then runs its command on a one-session file,
//   where it must write exactly one score, for that session's model, arm, task and trial, and score nothing from a
//   malformed file;
// - judge: a loop's grader is deterministic, so its judge line names the grader.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sampleMatch } from "../adapters/_fake/host.ts";
import type { ReasonCode } from "../errors/codes.ts";
import type { SpendLease } from "../runner/spend.ts";
import { exposed, graderPinProblem, h2hRunner, l1Runner, reviewUnitsRunner, type ArmRunner, type ArmSession } from "../workbench/arms.ts";
import { LogError, readLog, type LogRow } from "../workbench/log.ts";
import { checkLoop, type ArmRole, type Frozen, type LoopConfig } from "../workbench/loop.ts";
import { loopPaths } from "../workbench/ops.ts";
import { UNITS_PER_TARGET, type Read, type SmokeTarget, type SmokeUnit } from "./target.ts";

export type LoopRead = { ok: true; config: LoopConfig } | { ok: false; closed: boolean; code: ReasonCode; message: string };

/**
 * A loop as compare reads it: the attempt log's hash chain verifies, it opens with its open row, loop.json still hashes to
 * the config that row froze, and no close row ends it. The same checks compare try makes before it spends.
 */
export function readLoop(dir: string): LoopRead {
  const paths = loopPaths(dir);
  if (!existsSync(paths.config) || !existsSync(paths.log)) return { ok: false, closed: false, code: "E_USAGE", message: dir + " is not an open loop (no loop.json and attempts.jsonl); open it with gstack-evals compare open" };
  let rows: LogRow[];
  try {
    rows = readLog(paths.log, paths.archive);
  } catch (e) {
    return { ok: false, closed: false, code: e instanceof LogError ? e.code : "E_LOG_CHAIN", message: (e as Error).message };
  }
  if (rows[0]?.kind !== "open") return { ok: false, closed: false, code: "E_LOG_CHAIN", message: paths.log + " does not start with its open row" };
  let config: LoopConfig;
  try {
    config = JSON.parse(readFileSync(paths.config, "utf8")) as LoopConfig;
  } catch (e) {
    return { ok: false, closed: false, code: "E_LOOP_CONFIG", message: paths.config + " does not parse: " + (e as Error).message };
  }
  if (checkLoop(config).frozen?.config_sha256 !== (rows[0].frozen as Frozen | undefined)?.config_sha256) return { ok: false, closed: false, code: "E_LOOP_CONFIG", message: paths.config + " changed after the loop opened; a loop's config is frozen at open" };
  if (rows.some((r) => r.kind === "close")) return { ok: false, closed: true, code: "E_LOOP_CLOSED", message: "loop " + config.loop_id + " is closed; a closed loop spends nothing more" };
  return { ok: true, config };
}

/**
 * Loop dirs under a compare root (<root>/<skill>/<loop id>), or the root itself when it is a loop dir, that are not
 * closed; one that cannot be read, a named loop dir with no attempt log included, is kept so its target fails.
 */
export function openLoops(root: string): string[] {
  if (!existsSync(root)) return [];
  const named = existsSync(join(root, "loop.json"));
  const dirs = named ? [root] : readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((s) => readdirSync(join(root, s.name), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, s.name, d.name)));
  return dirs.filter((d) => named || (existsSync(join(d, "loop.json")) && existsSync(join(d, "attempts.jsonl")))).filter((d) => {
    const r = readLoop(d);
    return r.ok || !r.closed;
  }).sort();
}

export function loopRunner(c: LoopConfig, root: string): ArmRunner {
  if (c.runner.kind === "review-units") return reviewUnitsRunner(c as LoopConfig & { runner: typeof c.runner & { kind: "review-units" } }, { root });
  if (c.runner.kind === "l1") return l1Runner(c as LoopConfig & { runner: typeof c.runner & { kind: "l1" } }, { root });
  return h2hRunner(c as LoopConfig & { runner: typeof c.runner & { kind: "h2h" } }, { root });
}

const SMOKE_MODEL = "smoke";
const session = (u: SmokeUnit, arm: string, over: Partial<ArmSession>): ArmSession => ({ model: SMOKE_MODEL, arm: arm as ArmRole, task: u.id, trial: 1, value: 1, failure: null, opened: true, procedure: true, transcript: null, files: [], ...over });

/** A loop's Tier 0 target; scratch is a directory the caller made and removes after the run. */
export function loopTarget(dir: string, root: string, scratch: string): SmokeTarget {
  const read = readLoop(dir);
  if (!read.ok) throw new Error(read.code + " " + read.message);
  const c = read.config;
  const runner = loopRunner(c, root);
  const units = c.dev_slice.tasks.slice(0, UNITS_PER_TARGET).map((id) => ({ id, statement: "dev task " + id }));
  const shaOf = (arm: string) => (arm === "none" ? null : c.skill.base_sha);
  const lease: SpendLease = { lease_id: "<smoke>", item: c.ledger.item, run_id: c.loop_id, reserved_micros: 1, expires_at: "", route: runner.route(scratch) };
  const detector = (u: SmokeUnit, arm: string): string | null => {
    const e = c.exposure;
    if (!e) return "the loop has no exposure detector";
    if (e.kind === "harness") return exposed(e, session(u, arm, {})) && !exposed(e, session(u, arm, { opened: false })) ? null : "the harness detector does not tell an opened session from an unopened one";
    const samples = (e.kind === "transcript-regex" ? [e.open_pattern, e.procedure_pattern] : [e.procedure_pattern]).map(sampleMatch);
    if (samples.includes(null)) return "the loop's exposure detector uses a pattern the smoke cannot build a sample for, so its detector cannot be checked; use a plainer pattern";
    const work = mkdtempSync(join(scratch, "exposure-"));
    const orders = samples.length === 2 ? [samples, [...samples].reverse()] : [samples];
    const hit = orders.some((order, i) => {
      writeFileSync(join(work, "order-" + i + ".txt"), order.join("\n"));
      return exposed(e, session(u, arm, { transcript: join(work, "order-" + i + ".txt") }));
    });
    writeFileSync(join(work, "empty.txt"), "");
    const quiet = !exposed(e, session(u, arm, { transcript: join(work, "empty.txt") }));
    return hit && quiet ? null : "the loop's exposure detector " + (hit ? "fires on an empty session" : "does not fire on a sample of its own patterns");
  };
  const g = c.grader;
  const grader = g.kind === "native"
    ? {
        good: (u: SmokeUnit) => JSON.stringify(session(u, "candidate", {})),
        bad: (u: SmokeUnit) => JSON.stringify(session(u, "candidate", { value: null, failure: "upstream" })),
        parse: (text: string): Read => {
          const s = JSON.parse(text) as ArmSession;
          return s.failure === null && typeof s.value === "number" ? { ok: true, label: "the harness's outcome " + s.value } : { ok: false, reason: "the session has no outcome (" + s.failure + ")" };
        },
      }
    : {
        good: (u: SmokeUnit) => JSON.stringify(session(u, "candidate", { transcript: null })),
        bad: () => "not a sessions file",
        parse: (text: string, u: SmokeUnit): Read => {
          const pin = graderPinProblem(g, root);
          if (pin) return { ok: false, reason: pin + "; the grader was not run" };
          const work = mkdtempSync(join(scratch, "grade-"));
          writeFileSync(join(work, "sessions.jsonl"), text + "\n");
          const r = spawnSync(g.argv[0]!, [...g.argv.slice(1), join(work, "sessions.jsonl"), join(work, "scores.jsonl")], { cwd: root, encoding: "utf8", timeout: 60_000 });
          const scores = existsSync(join(work, "scores.jsonl")) ? readFileSync(join(work, "scores.jsonl"), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { model?: string; arm?: string; task?: string; trial?: number; value?: unknown }) : [];
          const own = scores.filter((s) => s.model === SMOKE_MODEL && s.arm === "candidate" && s.task === u.id && s.trial === 1);
          const v = own[0]?.value;
          return r.status === 0 && scores.length === 1 && own.length === 1 && typeof v === "number" ? { ok: true, label: g.id + " scored " + v } : { ok: false, reason: g.id + " exited " + r.status + " with " + scores.length + " score(s), " + own.length + " for the session's model, arm, task and trial" };
        },
      };
  return {
    id: "loop:" + c.loop_id,
    kind: "loop",
    units,
    arms: c.arms,
    start: (arm, u) => {
      const argv = runner.plan({ dir: mkdtempSync(join(scratch, "plan-")), arms: [{ role: arm as ArmRole, sha: shaOf(arm) }], models: c.models, tasks: [u.id], trials: 1, lease, allowance_usd: c.session_allowance_usd, record: "<record>", ledger: "<ledger>" });
      return { send: null, spec: argv.map((a) => a.join(" ")).join("\n") };
    },
    reply: () => "",
    exposure: (s) => {
      const ref = c.skill.repo + "@" + c.skill.base_sha;
      if (c.runner.kind === "review-units") {
        if (s.arm === "none" ? s.spec.includes(c.skill.base_sha) : !s.spec.includes(ref)) return s.arm === "none" ? "the none arm's command names the skill's sha" : "arm " + s.arm + "'s command does not name " + ref;
      } else if (c.runner.kind === "l1") {
        if (!c.runner.arm_map[s.arm as ArmRole]) return "the L1 arm map names no arm for " + s.arm;
        const labels = c.arms.map((a) => (c.runner as { arm_map: Record<string, string> }).arm_map[a]);
        if (new Set(labels).size !== labels.length) return "the L1 arm map gives two arms the same L1 arm (" + c.arms.map((a, i) => a + "=" + labels[i]).join(", ") + "), so their sessions could not be told apart";
      } else {
        const shortSha = c.skill.base_sha.slice(0, 12);
        if (s.arm === "none" && (s.spec.includes(c.skill.base_sha) || s.spec.includes(shortSha))) return "the none arm's command names the skill's sha";
        if (s.arm !== "none" && !c.runner.run_argv && !s.spec.includes(s.arm + "-" + shortSha)) return "arm " + s.arm + "'s command does not isolate its home with " + s.arm + "-" + shortSha;
      }
      return s.arm === "none" ? null : detector(s.unit, s.arm);
    },
    grader,
    judge: null,
    noJudge: "the loop's grader " + g.id + " is deterministic",
  };
}

