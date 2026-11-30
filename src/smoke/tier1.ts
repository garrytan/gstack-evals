// Copyright (c) 2026 Garry Tan. MIT License.
// Tier 1 of gstack-evals smoke (workbench plan v2, section 3.4; approved decision I1): real models on 1 unit per arm and
// model for a workbench loop, sized from the loop's measured cost of one session and admitted inside the try's $100 cap on
// the loop's own line item, never a separate item. The cells are the ones compare try's own smoke step runs (every arm but
// none, on every model, on the dev slice's first task), so the worst case here is the smoke_micros compare open froze.
// A lease is sized at the session allowance, so the metering proxy never cap-stops a session mid-run. Each host's sessions
// run on their own lease, one host after another, and the first failure stops the smoke: no further host is admitted, so a
// failed smoke spends nothing else. Each planned cell (model, arm, the dev slice's first task, trial 1) must come back as
// exactly one clean session, and a session for any other cell fails the smoke.
import type { ReasonCode } from "../errors/codes.ts";
import { usd } from "../runner/ledger/money.ts";
import type { Spend } from "../runner/spend.ts";
import type { ArmRunner, ArmSession } from "../workbench/arms.ts";
import { checkLoop, trySessions, type ArmRole, type LoopConfig } from "../workbench/loop.ts";

export interface Tier1Plan {
  loop_id: string;
  /** The loop's own line item; Tier 1 has no item of its own. */
  item: string;
  unit: string;
  hosts: { host: string; models: LoopConfig["models"]; arms: ArmRole[]; worst_micros: number }[];
  sessions: number;
  /** At the measured cost of one session. */
  expected_micros: number;
  /** At the session allowance: what the leases reserve. */
  worst_micros: number;
  try_worst_micros: number;
  try_cap_micros: number;
}

export type Refusal = { ok: false; code: ReasonCode; exit: 2 | 10; message: string };

const micros = (d: number) => Math.round(d * 1_000_000);

/** Sizes the smoke for a loop. A loop config compare open would refuse is refused here with its own code. */
export function planTier1(c: LoopConfig): { ok: true; plan: Tier1Plan } | Refusal {
  const { problems, frozen } = checkLoop(c);
  if (!frozen) {
    const p = problems[0]!;
    return { ok: false, code: p.code === "E_LOOP_TRY_CAP" ? "E_SMOKE_CAP" : p.code, exit: 2, message: problems.map((x) => x.message).join("; ") };
  }
  const arms = (c.arms as ArmRole[]).filter((a) => a !== "none");
  const allowance = micros(c.session_allowance_usd);
  const hosts = [...new Set(c.models.map((m) => m.host))].map((host) => {
    const models = c.models.filter((m) => m.host === host);
    return { host, models, arms, worst_micros: models.length * arms.length * allowance };
  });
  const sessions = trySessions(c).smoke;
  const worst = sessions * allowance;
  if (worst !== frozen.smoke_micros) return { ok: false, code: "E_SMOKE_CAP", exit: 2, message: "the smoke's worst case " + usd(worst) + " differs from the " + usd(frozen.smoke_micros) + " compare open froze" };
  return { ok: true, plan: { loop_id: c.loop_id, item: c.ledger.item, unit: c.dev_slice.tasks[0]!, hosts, sessions, expected_micros: sessions * micros(c.smoke_session_usd), worst_micros: worst, try_worst_micros: frozen.try_worst_micros, try_cap_micros: micros(c.per_try_cap_usd) } };
}

/** Admits the smoke on the loop's item: the item must hold a whole try's worst case, since the smoke runs inside a try. */
export function admitTier1(p: Tier1Plan, item: { cap_micros: number | null; left_micros: number; run_id: string | null } | undefined): { ok: true } | Refusal {
  if (!item?.cap_micros) return { ok: false, code: "E_LEDGER_MISSING", exit: 2, message: "line item " + p.item + " has no approved cap; the smoke spends only on the loop's own approved item" };
  if (item.run_id !== null && item.run_id !== p.loop_id) return { ok: false, code: "E_ITEM_BOUND", exit: 2, message: "line item " + p.item + " is bound to run " + item.run_id + ", not loop " + p.loop_id };
  if (item.left_micros < p.try_worst_micros) return { ok: false, code: "E_SMOKE_CAP", exit: 2, message: "line item " + p.item + " has " + usd(item.left_micros) + " left, less than one try's " + usd(p.try_worst_micros) + " worst case, which the smoke's " + usd(p.worst_micros) + " is part of" };
  return { ok: true };
}

export type Tier1Result = { ok: true; paid_micros: number; sessions: ArmSession[] } | (Refusal & { paid_micros: number; hosts_run: number });

/** Runs the smoke host by host on the loop's item, settling each lease from its metered journal; stops at the first failure. */
export async function runTier1(p: Tier1Plan, deps: { spend: Spend; runner: ArmRunner; dir: (host: string) => string; allowance_usd: number; sha: (role: ArmRole) => string | null; record: string; ledger: string }): Promise<Tier1Result> {
  let paid = 0;
  let hostsRun = 0;
  const all: ArmSession[] = [];
  const stop = (code: ReasonCode, exit: 2 | 10, message: string): Tier1Result => ({ ok: false, code, exit, message, paid_micros: paid, hosts_run: hostsRun });
  for (const h of p.hosts) {
    const dir = deps.dir(h.host);
    const admitted = deps.spend.admit(p.item, h.worst_micros, deps.runner.route(dir));
    if (!admitted.ok) return stop(admitted.code, admitted.exit, "the smoke on " + h.host + " was not admitted: " + admitted.message);
    hostsRun++;
    let sessions: ArmSession[] = [];
    let error: unknown = null;
    try {
      sessions = await deps.runner.run({ dir, arms: h.arms.map((role) => ({ role, sha: deps.sha(role) })), models: h.models, tasks: [p.unit], trials: 1, lease: admitted.lease, allowance_usd: deps.allowance_usd, record: deps.record, ledger: deps.ledger });
    } catch (e) {
      error = e;
    }
    const settled = deps.spend.settle(admitted.lease);
    if (settled.ok) paid += settled.close.spent_micros + settled.close.unknown_micros;
    if (error) return stop("E_SMOKE_FAILED", 2, "the smoke on " + h.host + " failed: " + (error instanceof Error ? error.message : String(error)) + (settled.ok ? "" : "; its lease " + admitted.lease.lease_id + " did not settle either (" + settled.code + " " + settled.message + ")") + "; nothing else runs");
    if (!settled.ok) return stop(settled.code, 2, "the smoke's lease " + admitted.lease.lease_id + " did not settle: " + settled.message);
    const cell = (s: { model: string; arm: string; task: string; trial: number }) => s.model + " " + s.arm + " " + s.task + " trial " + s.trial;
    const planned = new Set(h.models.flatMap((m) => h.arms.map((role) => cell({ model: m.id, arm: role, task: p.unit, trial: 1 }))));
    const broken = [
      ...h.models.flatMap((m) => h.arms.flatMap((role) => {
        const own = sessions.filter((s) => s.model === m.id && s.arm === role && s.task === p.unit && s.trial === 1);
        if (!own.length) return [role + " on " + m.id + " ran no session"];
        if (own.length > 1) return [role + " on " + m.id + " ran " + own.length + " sessions for one cell"];
        return own[0]!.failure === null ? [] : [role + " on " + m.id + ": " + own[0]!.failure];
      })),
      ...sessions.filter((s) => !planned.has(cell(s))).map((s) => cell(s) + " is a session the smoke did not plan"),
    ];
    if (broken.length) return stop("E_SMOKE_FAILED", 2, "the smoke on " + h.host + " failed (" + broken.join("; ") + "); nothing else runs");
    all.push(...sessions);
  }
  return { ok: true, paid_micros: paid, sessions: all };
}
