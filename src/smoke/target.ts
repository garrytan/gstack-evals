// Copyright (c) 2026 Garry Tan. MIT License.
// Tier 0 of gstack-evals smoke (workbench plan v2, section 3.4; GST-3227): keyless checks on 3 fixed units for every
// non-frozen lane, and on the first 3 dev tasks (or all of them, when the slice holds 2) of every open workbench loop, against the fake upstream in upstream.ts. Four checks per arm and unit:
// - start: the arm's first request, built by the lane's own code, reaches the fake upstream and its answer comes back
//   through the judge adapter's reader; an arm with no model call (a workbench loop's runner, or an arm that runs no
//   session by design) starts when its own code builds its command or spec;
// - exposure: the part under test reaches the arm (its command, opening, install or pin), and the no-gstack arm carries
//   none of the gstack arms' parts; a lane with its own exposure reader uses it;
// - grader: the lane's grader reads a well-formed reply and rejects a malformed one;
// - judge: the lane's judge request goes out through the adapter and its reader returns a well-formed label. A lane with
//   no model judge names why, and its judge line says so.
// Any throw from lane code fails that check with the message. A run passes only when every line passed.
import type { ReasonCode } from "../errors/codes.ts";
import type { Provider } from "../runner/pricing/prices.ts";
import { startUpstream, type Upstream } from "./upstream.ts";

export interface SmokeUnit {
  id: string;
  statement: string;
}

export interface ArmStart {
  /** The arm's first model request, or null for an arm whose harness starts without one here (a loop's runner command). */
  send: { provider: Provider; model: string; prompt: string } | null;
  /** What the arm sets beside its prompt, serialized by the lane's own code: install, pin, config, hooks or command line. */
  spec: string;
}

export type Read = { ok: true; label: string } | { ok: false; reason: string };

export interface Reader {
  /** The well-formed text this reader reads, given the reply the arm received. */
  good(unit: SmokeUnit, reply: string): string;
  /** A malformed text the reader must reject. */
  bad(unit: SmokeUnit): string;
  parse(text: string, unit: SmokeUnit): Read;
}

export interface JudgeReader extends Reader {
  provider: Provider;
  model: string;
  prompt(unit: SmokeUnit, reply: string): string;
}

export interface Seen {
  arm: string;
  unit: SmokeUnit;
  /** The request text the fake upstream received, or "" for an arm with no request. */
  sent: string;
  spec: string;
  reply: string;
}

export interface SmokeTarget {
  /** A lane's folder name, or loop:<loop id>. */
  id: string;
  kind: "lane" | "loop";
  units: readonly SmokeUnit[];
  arms: readonly string[];
  /** Builds the arm's start with the lane's own code; null: the arm runs no session by design. Throws when it cannot start. */
  start(arm: string, unit: SmokeUnit): ArmStart | null;
  /** The reply the fake upstream gives the arm. */
  reply(arm: string, unit: SmokeUnit): string;
  /** Why the part under test did not reach the arm, or why the no-gstack arm carries a gstack part; null when clean. */
  exposure(seen: Seen): string | null;
  /** The lane's grader, or "judge" when the lane's judge is its grader. */
  grader: Reader | "judge";
  judge: JudgeReader | null;
  /** Why the lane has no model judge; required when judge is null. */
  noJudge?: string;
}

export type CheckName = "target" | "start" | "exposure" | "grader" | "judge";

export interface CheckLine {
  target: string;
  check: CheckName;
  arm: string | null;
  unit: string | null;
  ok: boolean;
  code: ReasonCode | null;
  detail: string;
}

const CODE: Record<CheckName, ReasonCode> = { target: "E_SMOKE_TARGET", start: "E_SMOKE_ARM_START", exposure: "E_SMOKE_EXPOSURE", grader: "E_SMOKE_GRADER", judge: "E_SMOKE_JUDGE" };
export const UNITS_PER_TARGET = 3;

/** A marker of the part under test, and where it must reach the arm: the request the model receives, or the arm's spec. */
export interface Part {
  in: "sent" | "spec";
  text: string;
}

/** Exposure by markers: each gstack arm's parts must all reach it where they belong, and an arm with no parts must carry none of the others'. */
export function markerExposure(arms: readonly string[], parts: (arm: string, unit: SmokeUnit) => Part[]): (seen: Seen) => string | null {
  return (s) => {
    const has = (p: Part) => (p.in === "sent" ? s.sent : s.spec).includes(p.text);
    const show = (ps: Part[]) => ps.map((p) => JSON.stringify(p.text.slice(0, 60)) + " in its " + (p.in === "sent" ? "request" : "spec")).join(", ");
    const own = parts(s.arm, s.unit);
    if (own.length) {
      const missing = own.filter((p) => !has(p));
      return missing.length ? "the part under test did not reach arm " + s.arm + ": missing " + show(missing) : null;
    }
    const leaked = arms.filter((a) => a !== s.arm).flatMap((a) => parts(a, s.unit)).filter(has);
    return leaked.length ? "arm " + s.arm + " carries no part under test but holds another arm's: " + show(leaked) : null;
  };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

function readsBoth(r: Reader, good: string, unit: SmokeUnit): { ok: boolean; detail: string } {
  const g = r.parse(good, unit);
  if (!g.ok) return { ok: false, detail: "rejected a well-formed reply: " + g.reason };
  const b = r.parse(r.bad(unit), unit);
  if (b.ok) return { ok: false, detail: "accepted a malformed reply as " + JSON.stringify(b.label) };
  return { ok: true, detail: "read " + JSON.stringify(g.label) + " and rejected a malformed reply (" + b.reason + ")" };
}

function targetProblem(t: SmokeTarget): string | null {
  const distinct = new Set(t.units.map((u) => u.id)).size === t.units.length;
  if (t.kind === "lane" && (t.units.length !== UNITS_PER_TARGET || !distinct)) return "needs exactly " + UNITS_PER_TARGET + " fixed units with distinct ids, not " + t.units.length;
  if (t.kind === "loop" && (!t.units.length || t.units.length > UNITS_PER_TARGET || !distinct)) return "needs 1 to " + UNITS_PER_TARGET + " dev tasks with distinct ids, not " + t.units.length;
  if (!t.arms.length || new Set(t.arms).size !== t.arms.length) return "needs one or more distinct arms";
  if (!t.judge && !t.noJudge) return "has no judge and does not say why";
  if (t.grader === "judge" && !t.judge) return "names its judge as its grader but has no judge";
  return null;
}

/** Runs Tier 0 over the targets on one fake upstream. */
export async function runTier0(targets: readonly SmokeTarget[], o: { upstream?: Upstream } = {}): Promise<{ ok: boolean; lines: CheckLine[] }> {
  const upstream = o.upstream ?? startUpstream();
  const lines: CheckLine[] = [];
  const line = (t: SmokeTarget, check: CheckName, arm: string | null, unit: string | null, ok: boolean, detail: string) => lines.push({ target: t.id, check, arm, unit, ok, code: ok ? null : CODE[check], detail });
  try {
    for (const t of targets) {
      const problem = targetProblem(t);
      if (problem) {
        line(t, "target", null, null, false, t.id + " " + problem);
        continue;
      }
      for (const unit of t.units) {
        for (const arm of t.arms) {
          const id = t.id + "/" + unit.id + "/" + arm;
          let start: ArmStart | null;
          try {
            start = t.start(arm, unit);
          } catch (e) {
            line(t, "start", arm, unit.id, false, "the arm did not start: " + message(e));
            continue;
          }
          if (start === null) {
            line(t, "start", arm, unit.id, true, "runs no session by design");
            continue;
          }
          let sent = "";
          let reply = "";
          if (start.send) {
            const expected = t.reply(arm, unit);
            const r = await upstream.send(id, start.send.provider, start.send.model, start.send.prompt, expected);
            sent = upstream.calls.filter((c) => c.id === id).at(-1)?.text ?? "";
            if (r.status !== 200 || r.stop.class !== "natural" || r.text !== expected) {
              line(t, "start", arm, unit.id, false, "the arm's first request came back " + r.status + " with stop " + r.stop.class + (r.text === expected ? "" : " and not the scripted reply"));
              continue;
            }
            reply = r.text;
            line(t, "start", arm, unit.id, true, start.send.provider + " " + start.send.model + ": " + sent.length + " characters sent, reply read back");
          } else {
            if (!start.spec.trim()) {
              line(t, "start", arm, unit.id, false, "the arm built an empty command or spec");
              continue;
            }
            line(t, "start", arm, unit.id, true, "built its command: " + start.spec.slice(0, 120));
          }
          try {
            const exposure = t.exposure({ arm, unit, sent, spec: start.spec, reply });
            line(t, "exposure", arm, unit.id, exposure === null, exposure ?? "the part under test reached the arm, and no other arm's part did");
          } catch (e) {
            line(t, "exposure", arm, unit.id, false, "the exposure check threw: " + message(e));
          }
          const judge = t.judge;
          try {
            const r = t.grader === "judge" ? readsBoth(judge!, judge!.good(unit, reply), unit) : readsBoth(t.grader, t.grader.good(unit, reply), unit);
            line(t, "grader", arm, unit.id, r.ok, (t.grader === "judge" ? "judge reader as grader: " : "") + r.detail);
          } catch (e) {
            line(t, "grader", arm, unit.id, false, "the grader threw: " + message(e));
          }
          if (!judge) {
            line(t, "judge", arm, unit.id, true, "no model judge: " + t.noJudge);
            continue;
          }
          try {
            const scripted = judge.good(unit, reply);
            const r = await upstream.send(id + "/judge", judge.provider, judge.model, judge.prompt(unit, reply), scripted);
            const read = r.status === 200 ? judge.parse(r.text, unit) : ({ ok: false, reason: "HTTP " + r.status } as Read);
            const bad = judge.parse(judge.bad(unit), unit);
            if (!read.ok) line(t, "judge", arm, unit.id, false, "the judge path returned no well-formed label: " + read.reason);
            else if (bad.ok) line(t, "judge", arm, unit.id, false, "the judge reader accepted a malformed reply as " + JSON.stringify(bad.label));
            else line(t, "judge", arm, unit.id, true, judge.provider + " " + judge.model + ": label " + JSON.stringify(read.label));
          } catch (e) {
            line(t, "judge", arm, unit.id, false, "the judge path threw: " + message(e));
          }
        }
      }
    }
  } finally {
    if (!o.upstream) upstream.stop();
  }
  return { ok: lines.length > 0 && lines.every((l) => l.ok), lines };
}
