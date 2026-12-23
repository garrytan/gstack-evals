// Copyright (c) 2026 Garry Tan. MIT License.
// Runs inside a full clone of gstack (cwd), with gstack's own code: the newest first-parent commit of origin/main that
// gstack's release cut reads as gated green, found the way crew/scripts/release-cut.ts planRelease walks its candidates
// (the same window, the same gate verdict and the same train and release-gate evidence), stopping at stable. It never reads
// the cut's floor, notes, freeze or version checks, which decide whether a cut runs, not which commit is green. Prints one
// JSON object; lanes/weekly-stable/resolve.ts decides from it.
//
//   (cd <gstack clone> && bun <this file> <owner/name> <now-epoch-ms>)
import { join } from "node:path";

const [repo, nowArg] = process.argv.slice(2);
if (!repo || !/^\d+$/.test(nowArg ?? "")) { console.error("usage: resolve-shim.ts <owner/name> <now-epoch-ms>"); process.exit(2); }
const now = Number(nowArg), cwd = process.cwd();
const cut = await import(join(cwd, "crew/scripts/release-cut.ts"));
const need = ["gitIn", "runGh", "readTrainNotes", "gateVerdict", "WINDOW_DAYS", "WINDOW_COMMITS"].filter((k) => cut[k] === undefined);
if (need.length) { console.log(JSON.stringify({ schema: 1, error: "gstack's release-cut.ts no longer exports " + need.join(", ") })); process.exit(0); }
const git = cut.gitIn(cwd), gh = cut.runGh;
const rev = (ref: string) => { const r = git(["rev-parse", "--verify", "-q", ref + "^{commit}"]); return r.ok ? r.out : null; };
const main = rev("refs/remotes/origin/main"), stable = rev("refs/remotes/origin/stable");
const notes = cut.readTrainNotes(git);
const since = new Date(now - cut.WINDOW_DAYS * 86_400_000).toISOString();
const list = main ? git(["rev-list", "--first-parent", "--max-count=" + cut.WINDOW_COMMITS, "--since=" + since, "refs/remotes/origin/main"]) : { ok: false, out: "" };
const window = list.ok && list.out ? list.out.split("\n") : [];
const gate = { evidence: notes.evidence, treeOf: (sha: string) => { const t = git(["rev-parse", sha + "^{tree}"]); return t.ok ? t.out : null; } };
const rows: { sha: string; green: boolean; via?: string; why?: string; pending?: boolean; unread?: true }[] = [];
let candidate: string | null = null;
if (!notes.error) for (const sha of window) {
  // The gate can read a green commit as red when one of its own reads failed, so a failed read makes its answer unknown.
  let unread = false;
  const v = cut.gateVerdict((args: string[]) => { const r = gh(args); if (r.status !== 0) unread = true; return r; }, repo, sha, gate);
  rows.push(v.green ? { sha, green: true, via: v.via } : { sha, green: false, why: v.why, pending: v.pending, ...(unread ? { unread } : {}) });
  if (v.green) { candidate = sha; break; }
  if (sha === stable) break;
}
// When stable itself is the newest green commit (pre-run change 13): stable's own release, then the one before it. A release is
// an annotated v<VERSION> tag with a published GitHub release; a rollback marks its release a prerelease (crew/docs/release-cut.md).
const release = (tag: string): "published" | "withdrawn" | null => {
  const seen = gh(["release", "view", tag, "--repo", repo, "--json", "isDraft,isPrerelease"]);
  if (seen.status !== 0) return null;
  try { const r = JSON.parse(seen.stdout); return r.isDraft !== false ? null : r.isPrerelease === false ? "published" : r.isPrerelease === true ? "withdrawn" : null; } catch { return null; }
};
type Release = { sha: string; tag: string; commits: number };
/** The release a commit is, by the annotated tag its own VERSION names, or null when it has none. Any other tag on it is ignored. */
const ownTag = (sha: string): { tag: string } | { error: string } | null => {
  const v = git(["show", sha + ":VERSION"]), tag = "v" + v.out.trim(), type = git(["for-each-ref", "--points-at=" + sha, "--format=%(objecttype)", "refs/tags/" + tag]);
  return !v.ok || !type.ok ? { error: "the release tag at " + sha.slice(0, 12) + " could not be read" } : type.out === "tag" && /^v\d+(\.\d+){3}$/.test(tag) ? { tag } : null;
};
const stableRelease = (): Release | { error: string } => {
  const own = ownTag(stable!);
  if (!own || "error" in own) return own ?? { error: "no annotated tag for its VERSION points at stable" };
  return release(own.tag) === "published" ? { sha: stable!, tag: own.tag, commits: 0 } : { error: own.tag + ", stable's own release, is not published or could not be read" };
};
/** The nearest release behind stable on its first-parent line that no rollback withdrew. */
const previousStable = (): Release | { error: string } | null => {
  for (let from = stable!; ; ) {
    const d = git(["describe", "--abbrev=0", "--first-parent", "--match", "v[0-9]*", from + "^"]);
    if (!d.ok || !d.out) return null;
    const sha = rev("refs/tags/" + d.out), own = sha ? ownTag(sha) : { error: d.out + " could not be read" };
    if (own && "error" in own) return own;
    const state = own && release(own.tag);
    if (own && !state) return { error: own.tag + ", the release before stable, is not published or could not be read" };
    if (own && state === "published") return { sha: sha!, tag: own.tag, commits: Number(git(["rev-list", "--count", "--first-parent", sha + ".." + stable]).out) };
    from = sha!;
  }
};
const tags = stable ? git(["tag", "--points-at", stable, "-l", "v*"]).out.split("\n").filter(Boolean).sort() : [];
const facts = (sha: string | null) => {
  if (!sha) return null;
  const date = git(["show", "-s", "--format=%cI", sha]).out, version = git(["show", sha + ":VERSION"]);
  const desc = stable ? git(["merge-base", "--is-ancestor", stable, sha]).ok : null;
  const count = stable && desc ? Number(git(["rev-list", "--count", "--first-parent", stable + ".." + sha]).out) : null;
  return { sha, date, version: version.ok ? version.out.trim() : null, contains_stable: desc, first_parent_commits_since_stable: count };
};
console.log(JSON.stringify({
  schema: 1, repo, now: new Date(now).toISOString(), gstack_main: main, gstack_main_version: main ? git(["show", main + ":VERSION"]).out.trim() : null,
  stable, stable_tags: tags, stable_version: stable ? git(["show", stable + ":VERSION"]).out.trim() : null,
  window: { days: cut.WINDOW_DAYS, commits: window.length, since }, notes_error: notes.error, hold: notes.freeze,
  walked: rows, candidate: facts(candidate), ...(candidate && candidate === stable ? { stable_release: stableRelease(), previous_stable: previousStable() } : {}),
}));
