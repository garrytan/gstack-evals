import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanText } from "../scripts/blind-answers.ts";

// Every ID and answer here is invented.
const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "blind-answers.ts");
const flagged = (path: string, text: string) => scanText(text, path).map((h) => h.line);
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const LEAK = "case\tsource\tclass\texpected\tv1\tv1_score\nZZ1-BLIND-Q1-01\tmade up\tthing\tFAIL\tPASS\t90\nZZ1-BLIND-Q1-02\tmade up\tclean\tPASS\tPASS\t95\n";

describe("a blind, held-out or sealed case beside its answer is refused", () => {
  test("in TSV and CSV, with the shape of the file that leaked", () => {
    expect(flagged("wiki/board/x/verdicts.tsv", LEAK)).toEqual([2, 3]);
    expect(flagged("a.csv", 'id,note,label\n"heldout-7","a, b",bug\n')).toEqual([2]);
    expect(flagged("a.txt", "# made-up cases\n# case\tverdict\nsealed_12\tPASS\n")).toEqual([3]);
    expect(flagged("no-header.tsv", LEAK.split("\n").slice(1).join("\n"))).toEqual([1, 2]);
  });

  test("in CSV whatever its quotes do, since a line that can't be read is refused rather than passed", () => {
    const csv = (body: string, header = "id,note,expected") => flagged("a.csv", header + "\n" + body + "\n");
    expect(csv('open-1,"a ""b""",x\nBLIND-01,"two\nlines",FAIL\nBLIND-02,,PASS')).toEqual([3, 5]);
    expect(csv('BLIND-01,"two"words,FAIL\r')).toEqual([2]);
    expect(csv('BLIND-02,5" pipe,PASS\nopen-1,x,PASS')).toEqual([2]);
    expect(csv('open-1,5" pipe,x\nBLIND-01,x,FAIL\nopen-2,6" pipe,x')).toEqual([3]);
    expect(csv('BLIND-01,5" pipe,FAIL\nBLIND-02,"two\nlines",PASS')).toEqual([2, 3]);
    expect(csv('BLIND-01,"say ""a"", then\nb",FAIL')).toEqual([2]);
    expect(csv('BLIND-01, "two\nlines", FAIL')).toEqual([2]);
    expect(csv('open-1,"never closed,x\nBLIND-01,x,FAIL')).toEqual([3]);
    expect(csv('open-1, "stray\nBLIND-01,"a\nb",FAIL')).toEqual([3]);
    expect(csv('a,"two\nlines",FAIL,BLIND-01', "a,note,expected,id")).toEqual([3]);
    expect(csv("BLIND-01,x,FAIL", 'id,"two\nlines",expected')).toEqual([3]);
    expect(csv('open-1,5" pipe,PASS\nopen-2,x,PASS\nBLIND-01,y,FAIL', "# id,note,expected")).toEqual([4]);
    expect(csv("open-1,x,PASS\nBLIND-01,y,FAIL", 'id,note 5",expected')).toEqual([3]);
    expect(csv("BLIND-01,b,x,PASS", 'id,"n,ote",more,expected')).toEqual([2]);
    expect(csv('open-1,"a, b",PASS\nBLIND-01,y,FAIL', "# id,note,expected")).toEqual([3]);
    expect(csv("case,expected\nBLIND-01,FAIL", "# made up, by hand")).toEqual([3]);
    expect(csv("open-1,x,PASS\nBLIND-01,y,90", '"id","note","v1_score"')).toEqual([]);
    expect(csv('BLIND-01,"a\nb",90', "id,note,v1_score")).toEqual([]);
    expect(csv('open-1,"a, b\nc",FAIL')).toEqual([]);
  });

  test("in JSON, nested, keyed by case or grouped under a held-out key", () => {
    expect(flagged("a.json", JSON.stringify({ cases: [{ id: "BLIND-01", expectedVerdict: "FAIL" }, { id: "open-1", expectedVerdict: "FAIL" }] }, null, 2))).toEqual([4]);
    expect(flagged("a.json", JSON.stringify({ id: "held-out-3", truth: { label: "bug" } }))).toEqual([1]);
    expect(flagged("a.json", JSON.stringify({ expected: { "BLIND-01": "refund", "BLIND-02": "keep" } }))).toHaveLength(2);
    expect(flagged("a.json", JSON.stringify({ id: "BLIND-alpha", expected: 1 }))).toEqual([1]);
    expect(flagged("a.json", JSON.stringify({ "BLIND-01": "PASS" }))).toEqual([1]);
    expect(flagged("a.json", JSON.stringify({ held_out: [{ id: "c1", expected: "PASS" }], dev: [{ id: "c2", expected: "PASS" }] }))).toHaveLength(1);
  });

  test("in JSONL and Markdown, tables and fenced blocks both", () => {
    expect(flagged("a.jsonl", jsonl({ id: "open-1", answer: "x" }, { case_id: "holdout-9", answer: "x" }))).toEqual([2]);
    expect(flagged("a.jsonl", jsonl({ split: "held-out", id: "c9", expected: "PASS" }))).toEqual([1]);
    expect(flagged("a.md", "# Post\n\n| Case | Expected |\n| --- | --- |\n| `BLIND-04` | FAIL |\n")).toEqual([5]);
    expect(flagged("a.md", "Text\n\n```json\n" + JSON.stringify({ id: "BLIND-04", label: 1 }) + "\n```\n")).toEqual([4]);
  });

  test("by file name alone when the column can only be an answer key", () => {
    expect(flagged("wiki/board/x/blind-cases.tsv", "case\texpected\nc1\tFAIL\n")).toEqual([2]);
  });
});

describe("ordinary work passes", () => {
  test("dev suites, totals, withheld answers, blind judges' own verdicts and results without the answer", () => {
    expect(flagged("quick/x/dev-cases.json", JSON.stringify({ split: "dev", cases: [{ id: "dev-01", expected: "FAIL" }] }))).toEqual([]);
    expect(flagged("quick/x/dev-cases.json", JSON.stringify({ split: "dev", metadata: { dev_controls_excluded_from_blind: true }, cases: [{ case_id: "adv-01", expected: "FAIL", v1_blind_spot: "x" }] }))).toEqual([]);
    expect(flagged("quick/blind-suite/cases.jsonl", jsonl({ split: "dev", id: "c1", expected: "FAIL" }))).toEqual([]);
    expect(flagged("a.md", "| Split | Cases | Expected FAIL | Verdict |\n|---|---|---|---|\n| held-out | 45 | 23 | SHIP |\n")).toEqual([]);
    expect(flagged("a.tsv", "case\texpected\nheld-out total\t45\nBLIND-01\twithheld\n")).toEqual([]);
    expect(flagged("wiki/board/blind-rejudge/scores.tsv", "case\tjudge\tverdict\nc1\tm\tPASS\n")).toEqual([]);
    expect(flagged("a.tsv", "case\tv1\tv1_score\nBLIND-01\tPASS\t90\n")).toEqual([]);
    expect(flagged("a.jsonl", jsonl({ id: "blind-spot-3", label: "ux" }))).toEqual([]);
  });

  test("every file in this repo passes", () => {
    const r = spawnSync("bun", [SCRIPT, "--tree", "HEAD"], { cwd: ROOT, encoding: "utf8" });
    expect([r.status, r.stderr]).toEqual([0, ""]);
  }, 60_000);
});

describe("the pre-push hook", () => {
  const env = { PATH: process.env.PATH ?? "", HOME: mkdtempSync(join(tmpdir(), "blind-home-")), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const run = (cwd: string, script: string) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], { cwd, encoding: "utf8", env });
  const sh = (cwd: string, script: string) => {
    const r = run(cwd, script);
    if (r.status !== 0) throw new Error(script + "\n" + r.stderr);
    return r.stdout.trim();
  };
  const commit = (repo: string, files: Record<string, string>) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), body);
    }
    sh(repo, "git add -A && git commit -qm change");
  };
  const fixture = () => {
    const dir = mkdtempSync(join(tmpdir(), "blind-push-"));
    const repo = join(dir, "repo");
    sh(dir, "git init -q --bare -b main remote.git && git init -q -b main repo && git -C repo remote add origin ../remote.git");
    commit(repo, { "scripts/blind-answers.ts": readFileSync(SCRIPT, "utf8") });
    sh(repo, "git push -q origin main && bun scripts/blind-answers.ts install && git checkout -qb work");
    return repo;
  };
  const refs = (repo: string) => sh(repo, "git ls-remote origin");

  test("blocks a leak, even one a later commit deletes, and says where, why and what to do without quoting it", () => {
    const repo = fixture();
    const before = refs(repo);
    commit(repo, { "wiki/cases.tsv": LEAK });
    sh(repo, "git rm -q wiki/cases.tsv && git commit -qm remove");
    const r = run(repo, "git push origin work");
    expect(r.status).not.toBe(0);
    expect(refs(repo)).toBe(before);
    expect(r.stderr).toContain("E_BLIND_ANSWERS wiki/cases.tsv:2: ");
    expect(r.stderr).toContain("counts and a sha256 digest");
    expect(r.stderr).not.toMatch(/ZZ1-BLIND|FAIL/);
  }, 60_000);

  test("lets ordinary commits, branch deletions and a branch without the script through, and still checks that branch", () => {
    const repo = fixture();
    commit(repo, { "notes.md": "| Split | Cases |\n|---|---|\n| held-out | 45 |\n" });
    sh(repo, "git push -q origin work && git push -q origin :work");
    sh(repo, "git rm -q scripts/blind-answers.ts && git commit -qm old && git push -q origin work");
    commit(repo, { "cases.tsv": LEAK });
    expect(run(repo, "git push origin work").stderr).toContain("E_BLIND_ANSWERS cases.tsv:2: ");
  }, 60_000);

  test("scans commits it fetched from one place before pushing them to another", () => {
    const repo = fixture();
    sh(repo, "git init -q --bare -b main ../public.git");
    commit(repo, { "cases.tsv": LEAK });
    sh(repo, "git push -q --no-verify origin work && git remote set-url --push origin ../public.git");
    expect(run(repo, "git push origin work").stderr).toContain("E_BLIND_ANSWERS cases.tsv:2: ");
    expect(sh(repo, "git ls-remote ../public.git")).toBe("");
  }, 60_000);

  test("honours a waiver for those exact bytes only once it is on main, and says so", () => {
    const repo = fixture();
    commit(repo, { "cases.tsv": LEAK });
    const row = ["sealed.blind_answers", "cases.tsv", sh(repo, "git rev-parse HEAD:cases.tsv"), "made up"].join("\t") + "\n";
    commit(repo, { ".gstack/sealed-allow.tsv": row });
    expect(run(repo, "git push origin work").status).not.toBe(0);
    sh(repo, "git checkout -q main");
    commit(repo, { ".gstack/sealed-allow.tsv": row });
    sh(repo, "git push -q origin main && git checkout -q work");
    const waived = run(repo, "git push origin work 2>&1");
    expect(waived.status).toBe(0);
    expect(waived.stdout).toContain("blind-answers: waived cases.tsv: made up");
    commit(repo, { "cases.tsv": LEAK + "ZZ1-BLIND-Q1-03\tmade up\tthing\tFAIL\tPASS\t90\n" });
    expect(run(repo, "git push origin work").status).not.toBe(0);
  }, 60_000);

  test("a waiver covers neither one changed byte nor the same bytes at another path", () => {
    const repo = fixture();
    commit(repo, { "cases.tsv": LEAK });
    const row = ["sealed.blind_answers", "cases.tsv", sh(repo, "git rev-parse HEAD:cases.tsv"), "made up"].join("\t") + "\n";
    sh(repo, "git checkout -q main");
    commit(repo, { ".gstack/sealed-allow.tsv": row });
    sh(repo, "git push -q origin main");
    const push = (branch: string, path: string, body: string) => {
      sh(repo, "git checkout -qb " + branch + " main");
      commit(repo, { [path]: body });
      return run(repo, "git push origin " + branch);
    };
    const changed = push("changed", "cases.tsv", LEAK.replace("90", "91"));
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("E_BLIND_ANSWERS cases.tsv:2: ");
    const moved = push("moved", "copy.tsv", LEAK);
    expect(moved.status).not.toBe(0);
    expect(moved.stderr).toContain("E_BLIND_ANSWERS copy.tsv:2: ");
    expect(push("same", "cases.tsv", LEAK).status).toBe(0);
  }, 60_000);

  test("installs beside gstack's hook, never over someone else's, and bun install and Capy's setup both install it", () => {
    const repo = fixture();
    const hook = (name: string) => join(repo, ".git", "hooks", name);
    writeFileSync(hook("pre-push"), '#!/bin/sh\nbun "/x/gstack-redact-prepush"\n');
    sh(repo, "bun scripts/blind-answers.ts install");
    expect(readFileSync(hook("pre-push"), "utf8")).toContain("gstack-redact-prepush");
    expect(existsSync(hook("pre-push.local"))).toBe(true);
    writeFileSync(hook("pre-push"), "#!/bin/sh\nexit 0\n");
    const r = run(repo, "bun scripts/blind-answers.ts install");
    expect([r.status, readFileSync(hook("pre-push"), "utf8")]).toEqual([2, "#!/bin/sh\nexit 0\n"]);
    const install = "bun scripts/blind-answers.ts install";
    expect(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.prepare).toContain(install);
    const setup = JSON.parse(readFileSync(join(ROOT, ".capy", "setup.json"), "utf8")).scripts;
    expect([setup.initialize, setup.refresh]).toEqual([install, install]);
  }, 60_000);

  test("bun install finishes and says why when the hook can't go in, and leaves the setting and the other hook alone", () => {
    const { prepare } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
    const install = (setup: (repo: string) => void) => {
      const repo = fixture();
      sh(repo, "rm .git/hooks/pre-push");
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "made-up", private: true, scripts: { prepare } }));
      setup(repo);
      const r = run(repo, "bun install");
      return { repo, status: r.status, out: r.stdout + r.stderr };
    };
    const hook = (repo: string) => join(repo, ".git", "hooks", "pre-push");
    const plain = install(() => {});
    expect([plain.status, existsSync(hook(plain.repo))]).toEqual([0, true]);
    const set = install((repo) => sh(repo, "git config core.hooksPath .husky"));
    expect(set.out).toContain("E_BLIND_SCAN the hook was not installed: core.hooksPath is set");
    expect([set.status, sh(set.repo, "git config core.hooksPath"), existsSync(hook(set.repo))]).toEqual([0, ".husky", false]);
    const own = install((repo) => writeFileSync(hook(repo), "#!/bin/sh\nexit 0\n"));
    expect(own.out).toContain("E_BLIND_SCAN the hook was not installed: ");
    expect([own.status, readFileSync(hook(own.repo), "utf8")]).toEqual([0, "#!/bin/sh\nexit 0\n"]);
  }, 60_000);

  test("fails closed when git cannot list the commits", () => {
    const r = run(fixture(), "bun scripts/blind-answers.ts --range nope..HEAD");
    expect([r.status, r.stderr.startsWith("E_BLIND_SCAN ")]).toEqual([2, true]);
  });
});
