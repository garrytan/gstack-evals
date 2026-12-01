// Copyright (c) 2026 Garry Tan. MIT License.
// gstack-evals smoke: the inner-loop smoke tier (workbench plan v2, section 3.4; GST-3227). Tier 0 is keyless and runs in
// seconds: every non-frozen lane's arms and judge, and every open workbench loop's arms, on 3 fixed units against a fake
// upstream (target.ts). Tier 1 is real models, 1 unit per arm and model, for one workbench loop, sized to fit inside one
// try's cap and spent on the loop's own item (tier1.ts).
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../cli.ts";
import { rigAdmission } from "../rig/admission.ts";
import { ledgerStatus } from "../runner/ledger/ledger.ts";
import { openLocalLedger } from "../runner/ledger/local.ts";
import { usd } from "../runner/ledger/money.ts";
import { ledgerPath, recordPath } from "../runner/ledger/paths.ts";
import { createSpend } from "../runner/spend.ts";
import { LANE_TARGETS } from "./lanes.ts";
import { loopRunner, loopTarget, openLoops, readLoop } from "./loops.ts";
import { activeLanes, changedFiles, frozenLanes, laneFolders, lanesForChanges } from "./select.ts";
import { runTier0, type CheckLine, type SmokeTarget } from "./target.ts";
import { admitTier1, planTier1, runTier1 } from "./tier1.ts";

export const HELP = `Usage: gstack-evals smoke [--tier 0] [--lanes <a,b> | --changed [--base <ref>]] [--loops <compare root>]
       gstack-evals smoke --tier 1 --loop <loop dir> [--run] [--ledger <path>] [--record <path>]

Tier 0 (keyless, the default): each non-frozen lane's arms and judge on 3 fixed units, and each open workbench loop's
arms on the first 3 tasks of its dev slice (both, for a 2-task slice), against a fake upstream. Per arm and unit it
checks that the arm starts, the part under test reaches it, the grader reads a well-formed reply and rejects a
malformed one, and the judge path returns a well-formed label. A loop's command grader must match its sha256 pin
before it runs, as compare try requires.
  --lanes <a,b>     only these lanes; a frozen lane (scripts/frozen-lanes.txt) is skipped and says so
  --changed         only the non-frozen lanes this branch touches against --base (default origin/main), or every one
                    when src/smoke/, tests/smoke/, the frozen list or the shared code the targets use changed
                    (src/adapters/, src/workbench/, src/runner/, lanes/eng-review/)
  --loops <root>    also every open loop under a compare root (<root>/<skill>/<loop id>), or one loop dir

Tier 1 (real models): 1 unit per arm (none excepted) and model for one loop, sized from the loop's smoke_session_usd
and leased at its session allowance on the loop's own item, admitted only when the item still holds a whole try's
worst case. A standalone --run's spend shows in the ledger item only, not in the loop's attempt log. Without --run it prints the plan and
the admission and spends nothing. With --run it spends: each host's sessions run on their own lease and the first
failure stops the smoke with nothing else spent. compare try runs the same smoke as its own first step, so --run is
for checking a loop's harness before its first try. An L1 loop's --run refuses to start while 127.0.0.1:9911 (or
LEDGER_PORT) is already taken.

Known limits:
  1. Tier 1 sizes an L1 loop's lease from its sessions at the allowance only. It leaves out the VM's compute hours,
     which compare try adds to each lease, so launch.sh's VM reserve may not fit the lease and stops at a cap before
     any session runs. Until that is fixed, check an L1 loop's harness with compare try's own smoke step.
  2. Tier 0's tbv target builds the report turn from its frozen lens line and request text; it does not call
     lanes/tbv/request.ts buildRequest or validateRequest, so a change there is caught by tbv's own tests, not here.

Exit 0 every check passed, 2 a check failed or the smoke was refused, 10 a cap stop.`;

interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

function flagsOf(argv: string[]): Map<string, string> | string {
  const values = ["--tier", "--lanes", "--base", "--loops", "--loop", "--ledger", "--record"];
  const bools = ["--changed", "--run"];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (flags.has(a)) return a + " is given twice";
    if (bools.includes(a)) flags.set(a, "");
    else if (values.includes(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return a + " needs a value";
      flags.set(a, v);
    } else return "unknown argument " + JSON.stringify(a);
  }
  return flags;
}

const usage = (io: Io, message: string) => {
  io.err("E_USAGE " + message + "; gstack-evals smoke --help");
  return 2;
};

function report(io: Io, lines: CheckLine[]): void {
  for (const l of lines) {
    const where = [l.target, l.check, l.arm, l.unit].filter((x) => x !== null).join(" ");
    if (l.ok) io.out("PASS " + where + ": " + l.detail);
    else io.err(l.code + " " + where + ": " + l.detail);
  }
}

export async function smokeCli(argv: string[], io: Io, env: Record<string, string | undefined> = process.env, root = REPO_ROOT): Promise<number> {
  if (argv[0] === "--help" || argv[0] === "-h") {
    io.out(HELP);
    return 0;
  }
  const flags = flagsOf(argv);
  if (typeof flags === "string") return usage(io, flags);
  const tier = flags.get("--tier") ?? "0";
  if (tier === "1") return tier1(flags, io, env, root);
  if (tier !== "0") return usage(io, "--tier is 0 or 1, not " + JSON.stringify(tier));
  for (const f of ["--loop", "--run", "--ledger", "--record"]) if (flags.has(f)) return usage(io, f + " is a tier 1 flag");
  if (flags.has("--lanes") && flags.has("--changed")) return usage(io, "--lanes and --changed pick lanes two ways; give one");
  if (flags.has("--base") && !flags.has("--changed")) return usage(io, "--base goes with --changed");

  const frozen = new Set(frozenLanes(root));
  const folders = laneFolders(root);
  let lanes: string[];
  if (flags.has("--lanes")) {
    const asked = flags.get("--lanes")!.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = asked.filter((l) => !folders.includes(l));
    if (unknown.length) return usage(io, "no lane folder named " + unknown.join(", ") + " under lanes/");
    for (const l of asked.filter((x) => frozen.has(x))) io.out("SKIP " + l + ": frozen (scripts/frozen-lanes.txt)");
    lanes = asked.filter((l) => !frozen.has(l));
  } else if (flags.has("--changed")) {
    let files: string[];
    try {
      files = changedFiles(root, flags.get("--base") ?? "origin/main");
    } catch (e) {
      return usage(io, (e as Error).message);
    }
    const picked = lanesForChanges(files, activeLanes(root));
    for (const p of picked) io.out("LANE " + p.lane + ": " + p.why);
    lanes = picked.map((p) => p.lane);
  } else lanes = activeLanes(root);

  const targets: SmokeTarget[] = [];
  const broken: CheckLine[] = [];
  for (const lane of lanes) {
    const build = LANE_TARGETS[lane];
    if (!build) {
      broken.push({ target: lane, check: "target", arm: null, unit: null, ok: false, code: "E_SMOKE_TARGET", detail: "lane " + lane + " is not frozen and has no smoke target in src/smoke/lanes.ts; add one, or freeze the lane in scripts/frozen-lanes.txt" });
      continue;
    }
    try {
      targets.push(await build());
    } catch (e) {
      broken.push({ target: lane, check: "target", arm: null, unit: null, ok: false, code: "E_SMOKE_TARGET", detail: "lane " + lane + "'s smoke target did not load: " + (e as Error).message });
    }
  }
  const scratch = mkdtempSync(join(tmpdir(), "smoke-loops-"));
  try {
    if (flags.has("--loops")) {
      const loopsRoot = resolve(flags.get("--loops")!);
      if (!existsSync(loopsRoot) || !statSync(loopsRoot).isDirectory()) return usage(io, "--loops " + loopsRoot + " is not a directory; pass a compare root or a loop dir");
      const dirs = openLoops(loopsRoot);
      io.out("LOOPS " + loopsRoot + ": " + dirs.length + " open loop(s)");
      for (const dir of dirs) {
        try {
          targets.push(loopTarget(dir, root, scratch));
        } catch (e) {
          broken.push({ target: "loop:" + dir, check: "target", arm: null, unit: null, ok: false, code: "E_SMOKE_TARGET", detail: "loop " + dir + " did not load: " + (e as Error).message });
        }
      }
    }
    if (!targets.length && !broken.length) {
      io.out("smoke tier 0: nothing to run (no non-frozen lane selected and no open loop)");
      return 0;
    }
    const result = await runTier0(targets);
    const lines = [...broken, ...result.lines];
    report(io, lines);
    const failed = lines.filter((l) => !l.ok).length;
    io.out("smoke tier 0: " + (failed ? "FAIL, " + failed + " of " + lines.length + " checks failed" : "PASS, " + lines.length + " checks") + " over " + (targets.length + broken.length) + " target(s); frozen lanes skipped: " + [...frozen].filter((l) => folders.includes(l)).length);
    return failed ? 2 : 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function tier1(flags: Map<string, string>, io: Io, env: Record<string, string | undefined>, root: string): Promise<number> {
  for (const f of ["--lanes", "--changed", "--base", "--loops"]) if (flags.has(f)) return usage(io, f + " is a tier 0 flag");
  const dir = flags.get("--loop");
  if (!dir) return usage(io, "--tier 1 needs --loop <loop dir>");
  const read = readLoop(resolve(dir));
  if (!read.ok) {
    io.err(read.code + " " + read.message);
    return 2;
  }
  const c = read.config;
  const planned = planTier1(c);
  if (!planned.ok) {
    io.err(planned.code + " " + planned.message);
    return planned.exit;
  }
  const p = planned.plan;
  io.out("tier 1 smoke for loop " + p.loop_id + " on item " + p.item + ": " + p.sessions + " session(s) on unit " + p.unit + ", expected " + usd(p.expected_micros) + ", leased " + usd(p.worst_micros) + " inside the try's " + usd(p.try_worst_micros) + " worst case and " + usd(p.try_cap_micros) + " cap");
  for (const h of p.hosts) io.out("  " + h.host + ": " + h.arms.join(", ") + " on " + h.models.map((m) => m.id).join(", ") + ", lease " + usd(h.worst_micros));
  const record = recordPath(flags.get("--record"), env).path;
  const admitted = admitTier1(p, ledgerStatus(record, p.item)[0]);
  if (!admitted.ok) {
    io.err(admitted.code + " " + admitted.message);
    return admitted.exit;
  }
  if (!flags.has("--run")) {
    io.out("admitted on " + p.item + "; nothing was spent (add --run to spend)");
    return 0;
  }
  const runner = loopRunner(c, root);
  const problem = runner.preflight?.();
  if (problem) {
    io.err("E_TRY_PIN " + problem);
    return 2;
  }
  const taken = runner.busy?.();
  if (taken) {
    io.err("E_LEDGER_PORT_BUSY " + taken);
    return 2;
  }
  const ledger = ledgerPath(flags.get("--ledger"), env);
  const runDir = join(resolve(dir), "smoke", new Date().toISOString().replace(/[:.]/g, "-"));
  const local = runner.route(runDir).kind === "proxy" ? openLocalLedger(ledger) : null;
  try {
    const spend = createSpend({ record, local, run_id: c.loop_id, ...(c.runner.kind === "review-units" ? { requireAdmission: rigAdmission({ proof: "trial" }) } : {}), warn: (code, m) => io.err(code + " " + m) });
    const r = await runTier1(p, { spend, runner, dir: (host) => join(runDir, host), allowance_usd: c.session_allowance_usd, sha: (role) => (role === "none" ? null : c.skill.base_sha), record, ledger: ledger.path });
    if (!r.ok) {
      io.err(r.code + " " + r.message + "; paid " + usd(r.paid_micros) + " over " + r.hosts_run + " host(s)");
      return r.exit;
    }
    io.out("tier 1 smoke: PASS, " + r.sessions.length + " session(s), paid " + usd(r.paid_micros) + "; outputs in " + runDir);
    return 0;
  } finally {
    local?.close();
  }
}

export async function main(argv: string[]): Promise<number> {
  return smokeCli(argv, { out: (s) => console.log(s), err: (s) => console.error(s) });
}
