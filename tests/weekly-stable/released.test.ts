// Copyright (c) 2026 Garry Tan. MIT License.
// The released comparison (pre-run change 13): when the newest green commit is Stable itself, the week compares Stable with the
// Stable release before it, once per pair, and says so everywhere without reading as release advice. The release histories are
// real git repositories, resolved through the CLI.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evalPlanOf, latestHold, main, publishArgs, publishedRecords, publishMismatch, weekDecision, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import { armNamesOf, CHANGE12, CHANGE13, labelOf, MODELS, REPO, sessionsPerTaskOf, V2_TASKS, type ModelKey, type WeeklyArm } from "../../lanes/weekly-stable/pins.ts";
import { profileFor, taskLists } from "../../lanes/weekly-stable/plan.ts";
import { decide } from "../../lanes/weekly-stable/resolve.ts";
import { resultsMarkdown, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";
import { frontMatterDigests, sha256 } from "../../lanes/delivery-route/pins.ts";

const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "weekly-released-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Commit = { tag?: string; extra?: string; light?: string; stable?: boolean; green?: boolean; why?: string; version?: string };
type Published = { tag: string; candidate: number; stable: number; verdict: string; start?: string };
/** A made-up gstack: commits oldest first, green ones by the fake gate, and the weekly records already published. */
function resolveHistory(commits: Commit[], o: { published?: Published[]; unpublished?: string[]; withdrawn?: string[]; unreadTag?: number; unreadable?: string[]; args?: string[]; start?: string } = {}) {
  const dir = scratch(), repo = join(dir, "gstack"), bin = join(dir, "bin"), work = join(dir, "week"), pins = join(dir, "pins.json"), recs = join(dir, "recs");
  for (const d of [join(repo, "crew/scripts"), join(repo, "bin"), bin, recs]) mkdirSync(d, { recursive: true });
  const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(repo, "bin/gstack-eval-plan"), "process.exit(0);\n");
  writeFileSync(join(repo, "crew/scripts/release-cut.ts"), `import { spawnSync } from "node:child_process";
export const WINDOW_DAYS = 3650, WINDOW_COMMITS = 99;
export const runGh = (a: string[]) => { const r = spawnSync("gh", a, { encoding: "utf8" }); return { status: r.status, stdout: r.stdout, stderr: r.stderr }; };
export const gitIn = (cwd: string) => (a: string[]) => { if (a[0] === "for-each-ref" && a.includes("--points-at=" + process.env.UNREAD_TAG)) return { ok: false, out: "" }; const r = spawnSync("git", a, { cwd, encoding: "utf8" }); return { ok: r.status === 0, out: r.stdout.trim() }; };
export const readTrainNotes = () => ({ evidence: {}, error: null, freeze: null });
export const gateVerdict = (_gh: (a: string[]) => { status: number }, _repo: string, sha: string) => process.env.READS!.split(",").includes(sha) && _gh(["api", "runs"]).status !== 0 ? { green: false, why: "red check runs: Stable release", pending: false } : process.env.GREEN!.split(",").includes(sha) ? { green: true, via: "test" } : { green: false, why: JSON.parse(process.env.WHY!)[sha] ?? "no run", pending: false };
`);
  git("init", "-q", "-b", "main");
  const shas = commits.map((c, i) => {
    writeFileSync(join(repo, "VERSION"), (c.version ?? c.tag?.slice(1) ?? "1.0.0.0") + "\n");
    git("add", "."); git("commit", "-q", "--allow-empty", "-m", "c" + i);
    if (c.tag) git("tag", "-a", c.tag, "-m", c.tag);
    if (c.extra) git("tag", "-a", c.extra, "-m", c.extra);
    if (c.light) git("tag", c.light);
    if (c.stable) git("branch", "-f", "stable");
    return git("rev-parse", "HEAD");
  });
  const published = o.published ?? [];
  for (const p of published) writeFileSync(join(recs, p.tag), JSON.stringify({ week: "2026-W50", verdict: p.verdict, candidate: { sha: shas[p.candidate] }, stable: { sha: shas[p.stable] }, window: { start: p.start ?? "2026-12-11T22:00:00Z" } }));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
if [ "$2" = list ]; then echo '${JSON.stringify(published.map((p) => ({ tagName: p.tag })))}'; exit 0; fi
if [ "$2" = download ]; then case " ${(o.unreadable ?? []).join(" ")} " in *" $3 "*) echo "no assets match" >&2; exit 1;; esac; cat "${recs}/$3"; exit $?; fi
if [ "$2" = view ]; then case " ${(o.unpublished ?? []).join(" ")} " in *" $3 "*) echo "release not found" >&2; exit 1;; esac; case " ${(o.withdrawn ?? []).join(" ")} " in *" $3 "*) echo '{"isDraft":false,"isPrerelease":true}'; exit 0;; esac; echo '{"isDraft":false,"isPrerelease":false}'; exit 0; fi
exit 9
`, { mode: 0o755 });
  const v2 = JSON.parse(readFileSync(join(REPO, V2_TASKS.file), "utf8"));
  writeFileSync(pins, JSON.stringify({ schema: 1, payload_digests: Object.fromEntries([...v2.run, ...v2.pilot].map((t: string) => [t, "sha256:" + "a".repeat(64)])) }));
  const r = spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", work, "--now", "2026-12-25T22:00:00Z", "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--multilang-payload-pins", pins, ...(o.args ?? [])], { encoding: "utf8", env: { PATH: bin + ":" + process.env.PATH, HOME: dir, GSTACK_CLONE_URL: repo, GREEN: commits.flatMap((c, i) => (c.green ? [shas[i]!] : [])).join(","), UNREAD_TAG: o.unreadTag === undefined ? "none" : shas[o.unreadTag]!, READS: commits.flatMap((c, i) => (c.why === "failed read" ? [shas[i]!] : [])).join(","), WHY: JSON.stringify(Object.fromEntries(commits.map((c, i) => [shas[i]!, c.why]))) } });
  const week = existsSync(join(work, "week.json")) ? JSON.parse(readFileSync(join(work, "week.json"), "utf8")) as WeekFile : null;
  return { shas, week, work, out: r.stdout + r.stderr, reason: (week?.decision as { reason?: string } | undefined)?.reason };
}
// Two Stable releases with commits between and after them; only the newest Stable passed the gate.
const OLD: Commit = { tag: "v1.1.0.0", green: true }, NOW: Commit = { tag: "v1.2.0.0", stable: true, green: true };
const HISTORY: Commit[] = [{}, OLD, {}, {}, NOW, {}];

describe("which two commits a week compares", () => {
  test("Stable is the newest green commit: Stable against the Stable release before it", () => {
    const { shas, week, work, out } = resolveHistory(HISTORY);
    expect([week!.comparison, week!.candidate, week!.stable, week!.stable_tag, week!.decision.kind]).toEqual(["released", shas[4], shas[1], "v1.1.0.0", "run"]);
    expect(week!.decision).toMatchObject({ candidate: { tag: "v1.2.0.0", via: "test" }, commits: 3 });
    expect(out).toContain("Stable v1.2.0.0, already released, against the Stable before it");
    const p = profileFor("ws-2026-12-25-1", week!, REPO, work), inputs: Record<string, string> = {};
    p.parts("ws-2026-12-25-1", () => "", inputs);
    expect(Object.keys(inputs).some((k) => k.includes("change-13"))).toBe(true);
  }, 60_000);
  test("a normal week, with a green commit newer than Stable, is unchanged", () => {
    const { shas, week, out } = resolveHistory([...HISTORY, { green: true }]);
    expect([week!.comparison, week!.candidate, week!.stable, week!.stable_tag, "comparison" in week!.decision]).toEqual([undefined, shas[6], shas[4], "v1.2.0.0", false]);
    expect(out).not.toContain("already released");
  }, 60_000);
  test("a pair with a published result runs nothing, whether a released comparison or a usual week measured it", () => {
    for (const [tag, verdict] of [["weekly-2026-w51-released", "REGRESSION"], ["weekly-2026-w50", "NO_CHANGE"]] as const) {
      const { week, reason } = resolveHistory(HISTORY, { published: [{ tag, candidate: 4, stable: 1, verdict }] });
      expect([week!.decision.kind, week!.comparison, reason]).toEqual(["no-candidate", undefined, expect.stringContaining(tag + " already published a result for it against v1.1.0.0")]);
    }
  }, 60_000);
  test("an INCOMPLETE record of the pair, or a result for another pair, doesn't stop it", () => {
    for (const p of [{ tag: "weekly-2026-w51-released", candidate: 4, stable: 1, verdict: "INCOMPLETE" }, { tag: "weekly-2026-w50", candidate: 4, stable: 0, verdict: "GAIN" }, { tag: "weekly-2026-w50", candidate: 1, stable: 4, verdict: "GAIN" }]) expect(resolveHistory(HISTORY, { published: [p] }).week!.comparison).toBe("released");
  }, 60_000);
  test("a Stable with no release before it runs nothing", () => {
    const { week, reason } = resolveHistory([{}, {}, NOW]), root = resolveHistory([NOW]);
    expect([week!.decision.kind, reason]).toEqual(["no-candidate", expect.stringContaining("there is no Stable release before it to compare it with")]);
    expect(root.reason).toBe(reason!);
  }, 60_000);
  test("the Stable before is the nearest annotated release tag, and an unpublished one stops the week instead of being guessed past", () => {
    const { shas, week } = resolveHistory([{ tag: "v1.0.0.0" }, OLD, { light: "v1.1.5.0" }, { light: "nightly" }, NOW]);
    expect([week!.stable, week!.stable_tag]).toEqual([shas[1], "v1.1.0.0"]);
    const gone = resolveHistory(HISTORY, { unpublished: ["v1.1.0.0"] });
    expect([gone.week!.decision.kind, gone.reason]).toEqual(["incomplete", expect.stringContaining("v1.1.0.0, the release before stable, is not published")]);
  }, 60_000);
  test("a release a rollback withdrew, or a release-candidate tag, is never the Stable before", () => {
    const { shas, week } = resolveHistory([{}, OLD, { tag: "v1.1.1.0" }, { tag: "v1.1.5.0-rc.1" }, NOW], { withdrawn: ["v1.1.1.0"] });
    expect([week!.stable, week!.stable_tag, (week!.decision as { commits: number }).commits]).toEqual([shas[1], "v1.1.0.0", 3]);
    expect(resolveHistory([{}, OLD, NOW], { withdrawn: ["v1.1.0.0"] }).reason).toContain("there is no Stable release before it");
  }, 60_000);
  test("Stable's own release must be published too, under the annotated tag its VERSION names", () => {
    for (const o of [{ unpublished: ["v1.2.0.0"] }, { withdrawn: ["v1.2.0.0"] }]) {
      const { week, reason } = resolveHistory(HISTORY, o);
      expect([week!.decision.kind, reason]).toEqual(["incomplete", expect.stringContaining("v1.2.0.0, stable's own release, is not published")]);
    }
    expect(resolveHistory([OLD, { light: "v1.2.0.0", version: "1.2.0.0", stable: true, green: true }]).reason).toContain("no annotated tag for its VERSION points at stable");
    const extra = resolveHistory([OLD, { ...NOW, light: "v9.0.0.0" }]).week!.decision as { candidate: { tag: string } };
    expect(extra.candidate.tag).toBe("v1.2.0.0");
  }, 60_000);
  test("a newer commit whose gate could not be read stops the week, because Stable may not be the newest green commit", () => {
    for (const why of ["cannot read its check runs", "failed read"]) {
      const { week, reason } = resolveHistory([...HISTORY, { why }]);
      expect([why, week!.decision.kind, reason]).toEqual([why, "incomplete", expect.stringContaining("so stable may not be the newest green commit")]);
    }
  }, 60_000);
  test("only the tag a commit's own VERSION names makes it a release, and a tag that can't be read stops the week", () => {
    const { shas, week } = resolveHistory([OLD, { extra: "v9.0.0.0", version: "1.1.0.0" }, NOW]);
    expect([week!.stable, week!.stable_tag]).toEqual([shas[0], "v1.1.0.0"]);
    const two = resolveHistory([{}, { ...OLD, extra: "v1.1.0.1" }, NOW]);
    expect(two.week!.stable_tag).toBe("v1.1.0.0");
    const failed = resolveHistory([{ tag: "v1.0.0.0" }, OLD, NOW], { unreadTag: 1 });
    expect([failed.week!.decision.kind, failed.reason]).toEqual(["incomplete", expect.stringContaining("could not be read")]);
  }, 60_000);
  test("a second try in the week its record was published is refused before any spending, and so is a re-measure of it", () => {
    const published = [{ tag: "weekly-2026-w52-released", candidate: 4, stable: 1, verdict: "INCOMPLETE" }];
    const again = resolveHistory(HISTORY, { published });
    expect([again.week, again.out]).toEqual([null, expect.stringContaining("weekly-2026-w52-released is already published")]);
    for (const p of [{ ...published[0]!, verdict: "GAIN" }, { tag: "weekly-2026-w52", candidate: 4, stable: 4, verdict: "INCOMPLETE" }]) {
      const r = resolveHistory(HISTORY, { published: [p] });
      expect([r.week, r.out]).toEqual([null, expect.stringContaining(p.tag + " is already published")]);
    }
    const remeasure = resolveHistory([...HISTORY, { green: true }], { published, args: ["--remeasure", "1", "--week", "2026-12-25"] });
    expect([remeasure.week, remeasure.out]).toEqual([null, expect.stringContaining("weekly-2026-w52 ran as a released comparison")]);
  }, 60_000);
  test("an old released record that can't be read stops only the next released comparison, never a usual week", () => {
    const o = { published: [{ tag: "weekly-2026-w51-released", candidate: 1, stable: 0, verdict: "GAIN" }], unreadable: ["weekly-2026-w51-released"] };
    expect(resolveHistory([...HISTORY, { green: true }], o).week!.decision.kind).toBe("run");
    const { week, reason } = resolveHistory(HISTORY, o);
    expect([week!.decision.kind, reason]).toEqual(["incomplete", expect.stringContaining("so this pair may already have a result")]);
  }, 60_000);
  test("a commit a HOLD named is never measured again, and a re-measure never starts a released comparison", () => {
    const held = resolveHistory(HISTORY, { published: [{ tag: "weekly-2026-w50", candidate: 4, stable: 0, verdict: "HOLD" }] });
    expect([held.week!.decision.kind, held.week!.comparison]).toEqual(["held", undefined]);
    const cleared = resolveHistory(HISTORY, { published: [{ tag: "weekly-2026-w49", candidate: 4, stable: 0, verdict: "HOLD", start: "2026-12-04T22:00:00Z" }, { tag: "weekly-2026-w50", candidate: 2, stable: 1, verdict: "NO_CHANGE" }] });
    expect([cleared.week!.held, cleared.week!.decision.kind, cleared.reason]).toEqual([null, "no-candidate", expect.stringContaining("weekly-2026-w49 held that commit")]);
    const again = resolveHistory(HISTORY, { args: ["--remeasure", "1", "--week", "2026-12-25"] });
    expect([again.week!.decision.kind, again.week!.comparison]).toEqual(["no-candidate", undefined]);
  }, 60_000);
  test("a malformed Stable before never runs", () => {
    const s = "a".repeat(40), o = { schema: 1, stable: s, stable_tags: ["v1.2.0.0"], candidate: { sha: s, date: "d", version: "1", contains_stable: true, first_parent_commits_since_stable: 0 } };
    expect(["x", s].map((sha) => decide({ ...o, stable_release: { sha: s, tag: "v1.2.0.0" }, previous_stable: { sha, tag: "v1.1.0.0", commits: 1 } }, null, []).kind)).toEqual(["incomplete", "incomplete"]);
  });
});

const quietly = async (argv: string[]) => {
  const err: string[] = [], a = spyOn(console, "error").mockImplementation((...x) => { err.push(x.join(" ")); }), b = spyOn(console, "log").mockImplementation(() => {});
  try { return { code: await main(argv), err: err.join("\n") }; } finally { a.mockRestore(); b.mockRestore(); }
};
const TARS: Record<WeeklyArm, string> = { candidate: "tc", stable: "ts", none: "tn" }, RUN = taskLists().run;
const rowsOf = (passes: (arm: WeeklyArm, i: number) => boolean, tasks = RUN, m: ModelKey = "opus") => tasks.flatMap((task, i) => armNamesOf(m).flatMap((arm) => Array.from({ length: sessionsPerTaskOf(m, arm) }, (_, k) => ({
  schema: "b1-session/1", model: MODELS[m].id, wing: m, label: labelOf(m, arm), part: "s390-1", arm, task, trial: [m, task, arm, k].join("-"), outcome: "graded", reason: "graded", pass: passes(arm, i), reward: passes(arm, i) ? 1 : 0,
  allowance_stop: false, turn_cap: false, cost_usd: 0.4, safety_stop: false, audit_hits: [], responded: true, opened_at: "2026-12-25T23:00:00Z", tar_sha256: TARS[arm], listing: arm !== "none", listed: 1, hook_events: null, routed: null, skill_calls: [], skill_reads: 0,
}) as unknown as WeeklyRow)));
const report = async (rows: WeeklyRow[], comparison: "released" | undefined, o: Partial<WeekFile> = {}) => {
  const work = scratch(), out = join(work, "out"), table = join(work, "table.jsonl");
  const week = {
    series: 2, comparison, date: "2026-12-25", week_of: null, base: "ws-2026-12-25", seed: 1, start: "2026-12-25T22:00:00.000Z", candidate: "c".repeat(40), stable: "b".repeat(40), stable_tag: "v1.1.0.0", held: null, dropped: [], setup_failed: [], contamination: {},
    decision: { kind: "run", ...(comparison ? { comparison } : {}), candidate: { sha: "c".repeat(40), version: "1.2.0.0", date: "d", via: "test", ...(comparison ? { tag: "v1.2.0.0" } : {}) }, stable: { tag: "v1.1.0.0", sha: "b".repeat(40) }, commits: 3, hold: null },
    smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: { stop: null, at: "2026-12-25T23:30:00Z" }, ...o,
  };
  writeFileSync(join(work, "week.json"), JSON.stringify(week)); writeFileSync(table, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  mkdirSync(join(work, "gstack-clone/bin"), { recursive: true }); writeFileSync(join(work, "gstack-clone/bin/gstack-eval-plan"), "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(join(work, "plan-read")) + ", process.argv[4] ?? ''); process.exit(0);\n");
  for (const [k, parts] of [[1, ["smoke", "s390-1"]], [2, ["s390-2"]], [3, ["s390-3"]]] as const) {
    mkdirSync(join(work, "p" + k)); writeFileSync(join(work, "p" + k, "plan.json"), JSON.stringify({ item: "ws-2026-12-25-" + k, parts: parts.map((name) => ({ name })) }));
    for (const p of parts) writeFileSync(join(work, "p" + k, p + ".result.json"), JSON.stringify({ cap_stop: [], pulled: true }));
  }
  const r = await quietly(["report", table, work, "--out", out]), read = (f: string) => readFileSync(join(out, f), "utf8");
  return { ...r, out, plan: existsSync(join(work, "plan-read")) ? readFileSync(join(work, "plan-read"), "utf8") : "", rec: r.code === 0 ? JSON.parse(read("weekly.json")) : null, md: r.code === 0 ? read("results.md") : "", text: r.code === 0 ? read("report.txt") : "", page: r.code === 0 ? read("page-row.md") : "", publish: r.code === 0 ? JSON.parse(read("publish.json")) : null };
};
const none = () => ({ status: 0, stdout: "[]", stderr: "" });

const NOTE = "This compares Stable v1.2.0.0 with the Stable release before it, v1.1.0.0";
describe("what the result says", () => {
  const worse = (arm: WeeklyArm, i: number) => arm !== "candidate" || i % 3 !== 0;
  test("a loss is a REGRESSION in every file a reader sees, each names the comparison, and none says HOLD", async () => {
    const x = await report(rowsOf(worse), "released");
    expect(x.code).toBe(0);
    expect([x.rec.verdict, x.rec.comparison, x.rec.candidate, x.rec.stable.tag, x.rec.model_verdicts[MODELS.opus.id].verdict]).toEqual(["REGRESSION", "released", { sha: "c".repeat(40), tag: "v1.2.0.0" }, "v1.1.0.0", "REGRESSION"]);
    expect(x.rec.stale_after.verdict).toBe(x.rec.stale_after.flags);
    const p = publishArgs(x.publish, x.rec, "/o", none), args = "args" in p ? p.args : [], title = args[args.indexOf("--title") + 1]!, notes = args[args.indexOf("--notes") + 1]!;
    expect(title).toBe("gstack weekly benchmark 2026-W52, released v1.2.0.0 against v1.1.0.0: REGRESSION");
    for (const text of [x.rec.comparison_note, x.md, x.text, notes]) { expect(text).toContain(NOTE); expect(text).toContain("It is not advice on whether to release it."); }
    expect(x.page).toContain("| v1.1.0.0 " + "b".repeat(12) + " (the Stable before) | v1.2.0.0 " + "c".repeat(12) + " (already released, not advice on releasing it) | REGRESSION");
    for (const text of [JSON.stringify(x.rec), x.md, x.text, x.page, title, notes, JSON.stringify(x.publish)]) expect(text).not.toMatch(/HOLD|release candidate/);
    expect(x.plan).toContain(join(CHANGE13, "eval-plan-opus.md"));
    expect(weekDecision(x.rec)).toMatchObject({ passed: false, verdict: "REGRESSION" });
  });
  test("a usual week's record, words and plan stay as they were", async () => {
    const x = await report(rowsOf(worse), undefined);
    expect([x.rec.verdict, "comparison" in x.rec, "comparison_note" in x.rec, x.rec.candidate, x.rec.stale_after.verdict, x.publish.tag]).toEqual(["HOLD", false, false, { sha: "c".repeat(40) }, null, "weekly-2026-w52"]);
    expect(x.md + x.text + x.page).not.toMatch(/already released|REGRESSION/);
    expect(x.plan).toContain(join(CHANGE12, "eval-plan-opus.md"));
  });
  test("a gain is a GAIN and no difference is NO_CHANGE, still not advice", async () => {
    const gain = await report(rowsOf((arm, i) => arm !== "stable" || i % 3 !== 0), "released"), same = await report(rowsOf(() => true), "released");
    expect([gain.rec.verdict, same.rec.verdict]).toEqual(["GAIN", "NO_CHANGE"]);
    for (const x of [gain, same]) expect(x.md).toContain("not advice on whether to release it");
  });
  test("a released week whose arm failed to build still records which releases it compared", async () => {
    const work = scratch(), x = await report(rowsOf(() => true), "released"), out = join(work, "out");
    const w = JSON.parse(readFileSync(join(x.out, "../week.json"), "utf8"));
    writeFileSync(join(work, "week.json"), JSON.stringify({ ...w, setup_failed: ["candidate"], arms: null }));
    expect((await quietly(["record", work, "--out", out])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"))).toMatchObject({ verdict: "INCOMPLETE", comparison: "released", candidate: { tag: "v1.2.0.0" } });
    expect(readFileSync(join(out, "report.txt"), "utf8")).toContain(NOTE);
    expect(JSON.parse(readFileSync(join(out, "publish.json"), "utf8")).tag).toBe("weekly-2026-w52-released");
  });
});

describe("the interim look of a released comparison", () => {
  test("a stop reads REGRESSION with the note, and the report takes that word; a usual week's look still says HOLD", async () => {
    const rows = rowsOf((arm, i) => arm !== "candidate" || i % 3 !== 0);
    for (const [comparison, word, other] of [["released", "REGRESSION", "HOLD"], [undefined, "HOLD", "REGRESSION"]] as const) {
      const x = await report(rows, comparison, { look: null }), work = join(x.out, ".."), said: string[] = [], log = spyOn(console, "log").mockImplementation((...a) => { said.push(a.join(" ")); });
      try { expect(await main(["look", join(work, "table.jsonl"), work])).toBe(0); } finally { log.mockRestore(); }
      expect(said.join("\n")).toContain("WEEKLY LOOK STOP " + word + ":");
      expect(said.join("\n")).toContain("--stopped " + word);
      expect([said.join("\n").includes(other), said.join("\n").includes("already released")]).toEqual([false, comparison === "released"]);
      const missed = await quietly(["report", join(work, "table.jsonl"), work, "--out", join(work, "missed")]).catch((e) => ({ code: 2, err: String(e) }));
      expect([missed.code, missed.err.includes("--stopped " + word), missed.err.includes(other)]).toEqual([2, true, false]);
      const stopped = await quietly(["report", join(work, "table.jsonl"), work, "--out", join(work, "stopped"), "--stopped", word]);
      expect([stopped.code, JSON.parse(readFileSync(join(work, "stopped/weekly.json"), "utf8")).verdict]).toEqual([0, word]);
    }
  });
  test("a usual week refuses the released word", async () => {
    const x = await report(rowsOf(() => true), undefined), work = join(x.out, "..");
    expect((await quietly(["report", join(work, "table.jsonl"), work, "--out", join(work, "o2"), "--stopped", "REGRESSION"]).catch((e) => ({ code: 2, err: String(e) }))).code).toBe(2);
  });
});

describe("it stays away from gstack's release gate", () => {
  test("its tag is one gstack's release cut never reads, and publish refuses a record under the other kind's tag", async () => {
    const x = await report(rowsOf(() => true), "released"), GSTACK_TAG = /^weekly-\d{4}-w\d{2}(-r\d+)?$/;
    expect(x.publish.tag).toBe("weekly-2026-w52-released");
    expect(GSTACK_TAG.test(x.publish.tag)).toBe(false);
    expect(publishMismatch(x.publish, x.rec)).toBeNull();
    const usual = { ...x.rec, comparison: undefined };
    for (const [p, rec] of [[{ ...x.publish, tag: "weekly-2026-w52" }, x.rec], [{ ...x.publish, tag: "weekly-2026-w52-released-r1" }, x.rec], [x.publish, usual]] as const) expect(publishMismatch(p, rec)).toContain("run weekly report again");
  });
  const A = "a".repeat(40), B = "b".repeat(40), rec = (verdict: string, start: string, sha = A) => ({ week: "2026-W52", verdict, candidate: { sha }, stable: { sha: B }, window: { start } });
  const gh = (recs: Record<string, object>) => (args: string[]) => (args[1] === "list" ? { status: 0, stdout: JSON.stringify(Object.keys(recs).map((tagName) => ({ tagName }))), stderr: "" } : { status: 0, stdout: JSON.stringify(recs[args[2]!]), stderr: "" });
  test("it never sets or clears a HOLD, and each kind of record takes only its own words", () => {
    const hold = { "weekly-2026-w51": rec("HOLD", "2026-12-18T22:00:00Z") };
    for (const v of ["NO_CHANGE", "GAIN", "REGRESSION"]) expect(latestHold(gh({ ...hold, "weekly-2026-w52-released": rec(v, "2026-12-25T22:00:00Z", B) }))).toEqual({ held: { sha: A, week: "2026-W52" } });
    expect(latestHold(gh({ "weekly-2026-w52-released": rec("REGRESSION", "2026-12-25T22:00:00Z") }))).toEqual({ held: null });
    expect(publishedRecords(gh({ "weekly-2026-w52-released": rec("HOLD", "2026-12-25T22:00:00Z") }))).toHaveProperty("measured", { error: "weekly-2026-w52-released's verdict HOLD is not REGRESSION, GAIN, NO_CHANGE or INCOMPLETE" });
    const many = Object.fromEntries([...Array.from({ length: 250 }, (_, i) => ["v1.0." + i + ".0", {}]), ["weekly-2026-w51", rec("HOLD", "2026-12-18T22:00:00Z")]]), capped = (args: string[]) => (args[1] === "list" ? { ...gh(many)(args), stdout: JSON.stringify(Object.keys(many).slice(0, Number(args[args.indexOf("--limit") + 1])).map((tagName) => ({ tagName }))) } : gh(many)(args));
    expect(latestHold(capped)).toEqual({ held: { sha: A, week: "2026-W52" } });
    expect(latestHold(gh({ "weekly-2026-w52": rec("REGRESSION", "2026-12-25T22:00:00Z") }))).toHaveProperty("error");
  });
});

test("the released comparison's plans hold the same arms, tasks, sizes, limits and scoring as change 12's, and their post pins them", () => {
  const digests = frontMatterDigests(readFileSync(join(REPO, CHANGE13, "README.md"), "utf8"));
  for (const models of [["opus", "neon"], ["opus"]] as ModelKey[][]) {
    const file = evalPlanOf(models, 2, "released")!, now = readFileSync(join(REPO, file), "utf8"), usual = readFileSync(join(REPO, evalPlanOf(models, 2)!), "utf8");
    expect([file.startsWith(CHANGE13), digests.get(file.split("/").pop()!)]).toEqual([true, sha256(now)]);
    const from = (s: string) => s.slice(s.indexOf("## No-gstack arm")), arms = (s: string) => [...s.matchAll(/^- `([^`]+)`.*?((?:three|one) sessions? a task.*)$/gm)].map((m) => [m[1], m[2]]);
    expect(from(now)).toBe(from(usual));
    expect(arms(now)).toEqual(arms(usual));
    expect(arms(now).map((a) => a[0])).toEqual(resultsMarkdown([], [], "t", models).match(/`[^`]+`/g)!.map((x) => x.slice(1, -1)));
    expect(now).not.toMatch(/\bHOLD\b/);
  }
  expect(readFileSync(join(REPO, CHANGE13, "grader-selftest.json"), "utf8")).toBe(readFileSync(join(REPO, CHANGE12, "grader-selftest.json"), "utf8"));
});
