// wiki:check and errors:check block only on harm a later change cannot undo, and warn about the rest. Each case runs the real
// commands on a scratch repository, whose first commit is the base the wiki check compares merged posts with.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isStrict } from "../scripts/check-report.ts";
import { renderErrorsDoc } from "../src/errors/doc.ts";

const repoRoot = join(import.meta.dir, "..");
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const MERGED = "wiki/board/2026-10-28-gsta-9-merged.md";
const NEW = "wiki/board/2026-10-29-gsta-9-new.md";
const BUNDLE = "wiki/research/2026-10-28-gsta-9-bundle";
const SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const MARKER = "SEALED" + " ANSWER: 42";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const post = (path: string, extra: string[] = [], body = "Body.") => {
  const id = path.replace(/^wiki\/[^/]+\//, "").replace(/(?:\/README)?\.md$/, "");
  const kind = path.startsWith("wiki/research/") ? "research" : path.startsWith("wiki/plans/") ? "plan" : "decision";
  return ["---", "id: " + id, "kind: " + kind, "title: A title", "summary: A summary.", "author: GSTA-9", "date: " + id.slice(0, 10), "status: done", ...extra, "---", "", body, ""].join("\n");
};
const BAD_FRONT_MATTER = "---\nid: [unclosed\n---\n";

type Repo = { root: string; write: (path: string, text: string | Buffer) => void; wiki: (args?: string[], env?: Record<string, string>) => Result; errors: (args?: string[], env?: Record<string, string>) => Result };
type Result = { status: number | null; stdout: string; stderr: string };

function repo(base: Record<string, string | Buffer> = {}): Repo {
  const root = mkdtempSync(join(tmpdir(), "check-report-"));
  roots.push(root);
  const write = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const f of ["scripts/wiki.ts", "scripts/check-report.ts", "src/errors/doc.ts", "src/errors/codes.ts"]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    copyFileSync(join(repoRoot, f), join(root, f));
  }
  write("docs/errors.md", renderErrorsDoc());
  write("wiki/README.md", "# rules\n");
  write(MERGED, post(MERGED));
  for (const [path, text] of Object.entries(base)) write(path, text);
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "base"]]) expect(spawnSync("git", args, { cwd: root }).status).toBe(0);
  const run = (script: string[], env: Record<string, string>): Result => {
    const r = spawnSync(process.execPath, ["--no-env-file", ...script], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, ...env } });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return {
    root,
    write,
    wiki: (args = [], env = {}) => run(["scripts/wiki.ts", "check", "--base", "HEAD", ...args], env),
    errors: (args = [], env = {}) => run(["src/errors/doc.ts", "--check", ...args], env),
  };
}

describe("a problem a later change can fix", () => {
  test("bad front matter warns, passes, and is not reported as ok", () => {
    const r = repo();
    r.write(NEW, BAD_FRONT_MATTER);
    const out = r.wiki();
    expect(out.status).toBe(0);
    expect(out.stderr).toContain("warning: " + NEW + ":2: inline list must end with ]");
    expect(out.stdout).toStartWith("wiki: 1 warning(s), 1 posts; immutability checked against HEAD");
  });

  test("a stale docs/errors.md warns, passes, and is not reported as ok; a fresh one is ok", () => {
    const r = repo();
    expect(r.errors()).toMatchObject({ status: 0, stderr: "", stdout: expect.stringMatching(/^errors: ok, \d+ codes, docs\/errors\.md is fresh\n$/) });
    r.write("docs/errors.md", "# Reason codes\n");
    expect(r.errors()).toMatchObject({ status: 0, stdout: "errors: 1 warning(s), docs/errors.md is stale\n", stderr: expect.stringContaining("warning: docs/errors.md: stale") });
    rmSync(join(r.root, "docs/errors.md"));
    expect(r.errors()).toMatchObject({ status: 0, stderr: expect.stringContaining("warning: docs/errors.md: stale") });
  });

  test("names, folders, dates, attachments, cross-links and stray files all warn", () => {
    const r = repo();
    r.write("wiki/board/Notes.md", post("wiki/board/Notes.md"));
    r.write("wiki/board/2026-13-45-gsta-9-date.md", post("wiki/board/2026-13-45-gsta-9-date.md"));
    r.write("wiki/board/data.json", "{}");
    r.write("wiki/notes/x.md", "x");
    r.write("wiki/research/2026-10-29-gsta-9-empty/a.md", "a");
    r.write(NEW, post(NEW, ["supersedes: [2026-01-01-gsta-9-gone]"]));
    r.write(BUNDLE + "/README.md", post(BUNDLE + "/README.md", ["attachments:", "  - " + sha("x") + "  dir", "  - " + sha("x") + "  b.txt"]));
    r.write(BUNDLE + "/dir/a.txt", "a");
    r.write(BUNDLE + "/b.txt", "b");
    const out = r.wiki();
    for (const words of ["must be YYYY-MM-DD", "is not a real YYYY-MM-DD date", "wiki/board/data.json: unexpected file", "wiki/notes: unexpected file", "bundle has no README.md", "which does not exist", 'attachment path "dir" must be a file', '"b.txt" does not match its sha256', '"dir/a.txt" in the bundle is not listed']) expect(out.stderr).toContain(words);
    expect(out.stderr.split("\n").filter((l) => l && !l.startsWith("warning: ") && !l.startsWith("fix the warnings"))).toEqual([]);
    expect(out.status).toBe(0);
  });

  test("a committed INDEX.md warns, and is still scanned", () => {
    const r = repo({ "wiki/INDEX.md": "# Wiki index\n" });
    expect(r.wiki()).toMatchObject({ status: 0, stderr: expect.stringContaining("warning: wiki/INDEX.md: generated, so it must not be committed"), stdout: expect.stringMatching(/^wiki: 1 warning/) });
    expect(r.wiki(["--strict"]).status).toBe(1);
    r.write("wiki/INDEX.md", SECRET);
    expect(r.wiki()).toMatchObject({ status: 1, stderr: expect.stringContaining("possible secret") });
  });

  test("in GitHub Actions a warning is an annotation on the file, with the count and the list in the job summary", () => {
    const r = repo();
    r.write(NEW, BAD_FRONT_MATTER);
    r.write("docs/errors.md", "stale\n");
    const summary = join(r.root, "summary.md");
    writeFileSync(summary, "");
    const env = { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary };
    expect(r.wiki([], env)).toMatchObject({ status: 0, stderr: expect.stringContaining("::warning file=" + NEW + ",line=2,title=wiki%3Acheck::" + NEW + ":2: inline list must end with ]\n") });
    expect(r.errors([], env)).toMatchObject({ status: 0, stderr: expect.stringContaining("::warning file=docs/errors.md,title=errors%3Acheck::docs/errors.md: stale") });
    const text = readFileSync(summary, "utf8");
    expect(text).toContain("### wiki:check: 1 warning(s), not blocking\n\n<pre>\n" + NEW + ":2: inline list");
    expect(text).toContain("### errors:check: 1 warning(s), not blocking\n");
  });
});

describe("harm that cannot be undone still fails", () => {
  const blocked = (r: Repo, words: string) => {
    const out = r.wiki();
    expect(out.stderr.split("\n")).toContainEqual(expect.stringMatching(new RegExp("^(?!warning: ).*" + words)));
    expect([out.status, out.stdout.startsWith("wiki: ok")]).toEqual([1, false]);
    return out;
  };

  test("a secret, on its own and in a post whose front matter cannot be read", () => {
    for (const text of [post(NEW, [], SECRET), BAD_FRONT_MATTER + SECRET + "\n", "no front matter " + SECRET, "---\r\nid: x\r\n---\r\n" + SECRET]) {
      const r = repo();
      r.write(NEW, text);
      expect(blocked(r, "possible secret").stderr).not.toContain(SECRET);
    }
    const both = repo();
    both.write(NEW, BAD_FRONT_MATTER + SECRET + "\n");
    expect(both.wiki().stdout).toStartWith("wiki: 1 problem(s), 1 warning(s), ");
  });

  test("a secret in a stray file", () => {
    const r = repo();
    r.write("wiki/notes/x.txt", SECRET);
    blocked(r, "possible secret");
  });

  test("a sealed marker, in a readable and an unreadable post, and a marker pattern that does not compile", () => {
    for (const text of [post(NEW, [], MARKER), BAD_FRONT_MATTER + MARKER + "\n"]) {
      const r = repo();
      r.write(NEW, text);
      blocked(r, "sealed marker");
    }
    const r = repo();
    r.write(".gstack/pregate.json", JSON.stringify({ sealed: { answer_markers: ["("] } }));
    blocked(r, "does not compile");
  });

  test("a post that cannot be opened or is not text, whatever its front matter", () => {
    const link = repo();
    symlinkSync("nowhere", join(link.root, NEW));
    blocked(link, NEW + ": cannot be opened, so it was not scanned");
    for (const bytes of [Buffer.from(post(NEW, [], SECRET), "utf16le"), Buffer.concat([Buffer.from(post(NEW)), Buffer.from([0xff, 0xfe])]), Buffer.from(post(NEW) + "\0")]) {
      const r = repo();
      r.write(NEW, bytes);
      blocked(r, NEW + ": is not UTF-8 text, so it was not scanned");
    }
  });

  test("a binary attachment passes only when its bundle pins it", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const readme = (digest: string) => post(BUNDLE + "/README.md", ["attachments:", "  - " + digest + "  chart.png"]);
    const pinned = repo({ [BUNDLE + "/README.md"]: readme(sha(png)), [BUNDLE + "/chart.png"]: png });
    expect(pinned.wiki()).toMatchObject({ status: 0, stderr: "", stdout: expect.stringMatching(/^wiki: ok, 2 posts/) });
    for (const text of [readme(sha("other")), post(BUNDLE + "/README.md"), BAD_FRONT_MATTER]) {
      const r = repo();
      r.write(BUNDLE + "/README.md", text);
      r.write(BUNDLE + "/chart.png", png);
      blocked(r, "chart.png: is not UTF-8 text");
    }
  });

  test("a merged post edited, broken, renamed or given a second or made-up status, while a real status change passes", () => {
    const status = (to: string) => post(MERGED).replace("status: done", to);
    for (const text of [post(MERGED, [], "Edited."), BAD_FRONT_MATTER, post(MERGED).replaceAll("\n", "\r\n"), status("status: done\nstatus: a new claim"), status("status: a new claim"), status("")]) {
      const r = repo();
      r.write(MERGED, text);
      blocked(r, "merged post was edited");
    }
    const gone = repo();
    rmSync(join(gone.root, MERGED));
    blocked(gone, "removed or renamed");
    const open = repo();
    open.write(MERGED, status("status: open"));
    expect(open.wiki()).toMatchObject({ status: 0, stderr: "" });
  });

  test("a merged post that landed with bad front matter still cannot be edited", () => {
    const r = repo({ [NEW]: BAD_FRONT_MATTER });
    expect(r.wiki().status).toBe(0);
    appendFileSync(join(r.root, NEW), "more\n");
    blocked(r, "merged post was edited");
  });

  test("a bad waiver row, and one whose edit hides or changes a bundle's attachments", () => {
    const bad = repo();
    bad.write("wiki/edits/a.tsv", "one field\n");
    blocked(bad, "a waiver row is four tab-separated fields");
    const file = BUNDLE + "/README.md";
    const waive = (before: string, after: string) => {
      const r = repo({ [file]: before, [BUNDLE + "/a.txt"]: "a" });
      r.write(file, after);
      r.write("wiki/edits/a.tsv", [file, sha(before), sha(after), "why"].join("\t") + "\n");
      return r;
    };
    const good = post(file, ["attachments:", "  - " + sha("a") + "  a.txt"]);
    blocked(waive(good, BAD_FRONT_MATTER), "changes the bundle's attachment names");
    blocked(waive(BAD_FRONT_MATTER, BAD_FRONT_MATTER + "more\n"), "changes the bundle's attachment names");
    expect(waive(BAD_FRONT_MATTER, good).wiki()).toMatchObject({ status: 0, stderr: "" });
  });

  test("a new eval plan with no budget, however its front matter or place is broken", () => {
    const id = "2026-12-20-gsta-9-hook-prereg";
    const plain = "wiki/plans/2026-12-20-gsta-9-hook";
    const files: Record<string, string>[] = [
      { ["wiki/plans/" + id + ".md"]: BAD_FRONT_MATTER },
      { ["wiki/plans/" + id.toUpperCase() + ".md"]: BAD_FRONT_MATTER },
      { ["wiki/" + id + ".md"]: post("wiki/plans/" + id + ".md") },
      { ["wiki/plans/" + id + ".txt"]: "x" },
      { ["wiki/plans/" + id + "/plan.md"]: "x" },
      { [plain + ".md"]: "---\ntitle: \"Preregistration: does it help?\"\nid: [\n---\n" },
      { [plain + ".md"]: post(plain + ".md").replace("title: A title\n", "") + "\n# Preregistration: does it help?\n" },
      { [plain + ".md"]: post(plain + ".md").replace("id: 2026-12-20-gsta-9-hook", "id: " + id) },
    ];
    for (const f of files) {
      const r = repo();
      for (const [path, text] of Object.entries(f)) r.write(path, text);
      blocked(r, 'practice 3: no "## Pilots" section');
    }
  });

  test("a plan with no budget inside a folder that has no README, known only by its own name or its folder's", () => {
    const id = "2026-12-20-gsta-9-hook-prereg";
    for (const path of ["wiki/plans/drafts/" + id + ".md", "wiki/plans/drafts/deep/" + id + ".md", "wiki/plans/drafts/" + id + "/plan.md", "wiki/plans/drafts/" + id + "/README.md", "wiki/notes/drafts/" + id + "/plan.md"]) {
      const r = repo();
      r.write("wiki/plans/drafts/a-note.md", "A note.\n");
      r.write(path, "Plain text.\n");
      blocked(r, id + '[^:]*: practice 3: no "## Pilots" section');
    }
    const other = repo();
    other.write("wiki/plans/drafts/a-note.md", "A note.\n");
    expect(other.wiki().status).toBe(0);
  });

  test("a plan whose dates are not real calendar dates gets the newest rules", () => {
    const body = "## Judge check\n\nJudge: openai/gpt-6.3-astra scores anthropic/claude-opus-5-5\nLabelled outputs: 40\nKappa at least: 0.6\n";
    for (const date of ["2026-00-00", "2026-02-30", "2026-11-00"]) {
      const path = "wiki/plans/" + date + "-gsta-9-hook-prereg.md";
      const r = repo();
      r.write(path, post(path, [], body));
      blocked(r, "at least 100 labelled outputs");
      expect(r.wiki().stderr).toContain('no "## Pilots" section');
    }
  });

  test("a plan cannot pick older, looser rules with a missing or early date", () => {
    const path = "wiki/plans/2026-12-20-gsta-9-hook-prereg.md";
    const body = "## Judge check\n\nJudge: openai/gpt-6.3-astra scores anthropic/claude-opus-5-5\nLabelled outputs: 40\n";
    for (const date of ["", "date: 2026-10-01\n", "date: soon\n"]) {
      const r = repo();
      r.write(path, post(path, [], body).replace("date: 2026-12-20\n", date));
      blocked(r, "at least 100 labelled outputs");
    }
  });
});

describe("strict mode", () => {
  test("turns both warnings back into failures, by flag or by CHECK_STRICT", () => {
    const r = repo();
    r.write(NEW, BAD_FRONT_MATTER);
    r.write("docs/errors.md", "stale\n");
    for (const [args, env] of [[["--strict"], {}], [[], { CHECK_STRICT: "true" }]] as [string[], Record<string, string>][]) {
      const wiki = r.wiki(args, env);
      expect([wiki.status, wiki.stderr, wiki.stdout.split(",")[0]]).toEqual([1, NEW + ":2: inline list must end with ]\n", "wiki: 1 problem(s)"]);
      expect(r.errors(args, env)).toMatchObject({ status: 1, stdout: "errors: 1 problem(s), docs/errors.md is stale\n" });
    }
    expect([r.wiki([], { CHECK_STRICT: "false" }).status, r.errors([], { CHECK_STRICT: "false" }).status]).toEqual([0, 0]);
  });

  test("any value but empty, false or 0 is strict, so a typo never turns it off", () => {
    expect(["true", "1", "yes", "ture"].map((v) => isStrict([], { CHECK_STRICT: v }))).toEqual([true, true, true, true]);
    expect([undefined, "", "false", "FALSE", "0"].map((v) => isStrict([], { CHECK_STRICT: v }))).toEqual([false, false, false, false, false]);
  });

  test("a clean wiki and a fresh doc pass it", () => {
    const r = repo();
    expect(existsSync(join(r.root, MERGED))).toBe(true);
    expect([r.wiki(["--strict"]).status, r.errors(["--strict"]).status]).toEqual([0, 0]);
  });
});
