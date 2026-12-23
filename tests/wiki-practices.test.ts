import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ASTRA_63_FROM as WIKI_ASTRA_63_FROM, OPUS_56_FROM as WIKI_OPUS_56_FROM, checkWiki, gitBaseFiles } from "../scripts/wiki.ts";
import { ASTRA_63_FROM as ROSTER_ASTRA_63_FROM, OPUS_56_FROM as ROSTER_OPUS_56_FROM } from "../src/judge/roster.ts";

const repoRoot = join(import.meta.dir, "..");
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const PREREG_ID = "2026-11-20-geva-9-hook-prereg";
const PREREG = "wiki/plans/" + PREREG_ID + ".md";
const QUICK_ID = "2026-11-20-geva-9-hook-quick-look";
const QUICK = "wiki/plans/" + QUICK_ID + ".md";
const RESULTS_ID = "2026-11-20-geva-9-hook-results";
const RESULTS = "wiki/board/" + RESULTS_ID + ".md";

function post(id: string, kind: string, body: string, title = "A title"): string {
  return ["---", "id: " + id, "kind: " + kind, 'title: "' + title + '"', "summary: A summary.", "author: GEVA-9", "date: " + id.slice(0, 10), "status: open", "---", "", body].join("\n");
}

const PASSING_PREREG = `# Preregistration: does the hook help?

## Decision

- If the hook raises loads: it stays on by default.
- If the interval includes 0: it ships off by default.

## Pilots

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
|---|---|---|---|---|---|
| hook on | $400 | $40 | the hook log shows the line in every pilot session | 10 pilot outputs hand-labelled; the judge agrees on this arm | 6 tasks build and grade, 6 at once |
| no gstack | $300 | $30 | the read audit finds no gstack file read | 10 pilot outputs hand-labelled; the judge agrees on this arm | 6 tasks build and grade, 6 at once |

## Judge check

Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5
Labelled outputs: 40
Kappa at least: 0.6
Errors read: per arm
Labels by: people
Label notes: blind to arm

## Interim look

Planned paid spend: $700
At: half the units, 30 of 60, in seeded order
Stop bounds: |z| of at least 2.797 at the look and 1.977 at the end
Other looks: none
`;

const PASSING_QUICK = `# Quick look: does the edit help?

## Quick look

Question: does the shorter skill text still get the test run?
Decision: if it does, the cut goes to a counted run; if not, the cut is dropped.
Stop rule: stop at 10 sessions or $60, whichever comes first.
Paid cap: $60
Days: 1
`;

const PASSING_RESULTS = `# The hook raised loads

Call settled: the hook stays on by default (KEEP)
`;

function check(files: Record<string, string>, baseFiles: Map<string, Buffer> | null = new Map()): string[] {
  const root = mkdtempSync(join(tmpdir(), "wiki-practices-"));
  roots.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("wiki/README.md", "# rules\n");
  for (const [path, text] of Object.entries(files)) write(path, text);
  return checkWiki(root, { baseFiles, markers: [] }).problems.map((p) => p.file + ": " + p.message);
}

const prereg = (body: string, id = PREREG_ID, title = "Preregistration: does the hook help?") => ({ ["wiki/plans/" + id + ".md"]: post(id, "plan", body, title) });
const swap = (from: string | RegExp, to: string) => {
  const out = PASSING_PREREG.replace(from, to);
  if (out === PASSING_PREREG) throw new Error("fixture edit matched nothing: " + from);
  return out;
};
const has = (problems: string[], text: string) => problems.some((p) => p.includes(text));

describe("practice 1: the decision", () => {
  test("a prereg that names two outcomes passes", () => {
    expect(check(prereg(PASSING_PREREG))).toEqual([]);
  });

  test("a decision table with two rows passes", () => {
    const table = "## Decision\n\n| Result | What we do |\n|---|---|\n| Loads go up | Keep it on |\n| Interval includes 0 | Ship it off |\n";
    expect(check(prereg(swap(/## Decision\n\n- If[^\n]*\n- If[^\n]*\n/, table)))).toEqual([]);
  });

  test("a prereg with no decision section fails", () => {
    const problems = check(prereg(swap(/## Decision\n\n- If[^\n]*\n- If[^\n]*\n/, "")));
    expect(has(problems, 'practice 1: no "## Decision" section')).toBe(true);
  });

  test("a decision that names one outcome fails", () => {
    const problems = check(prereg(swap("- If the interval includes 0: it ships off by default.\n", "")));
    expect(has(problems, "practice 1: \"## Decision\" names 1 outcome(s)")).toBe(true);
  });
});

describe("practice 3: a pilot for every arm", () => {
  test("a pilot cap of exactly a tenth passes", () => {
    expect(check(prereg(PASSING_PREREG))).toEqual([]);
  });

  test("a prereg with no pilots section fails", () => {
    const problems = check(prereg(swap(/## Pilots\n[\s\S]*?(?=## Judge check)/, "")));
    expect(has(problems, 'practice 3: no "## Pilots" section')).toBe(true);
  });

  test("a pilot cap above a tenth of its arm's budget fails", () => {
    const problems = check(prereg(swap("| $300 | $30 |", "| $300 | $31 |")));
    expect(problems).toEqual([PREREG + ': practice 3: arm "no gstack" pilot cap $31 is more than a tenth of its budget $300']);
  });

  test("a pilot that does not show the part ran, the judge or the supply fails", () => {
    const problems = check(prereg(swap("| hook on | $400 | $40 | the hook log shows the line in every pilot session | 10 pilot outputs hand-labelled; the judge agrees on this arm | 6 tasks build and grade, 6 at once |", "| hook on | $400 | $40 | - | none |  |")));
    expect(has(problems, 'arm "hook on" does not say how its pilot shows the part under test ran')).toBe(true);
    expect(has(problems, 'arm "hook on" does not say how its pilot shows the tasks can be supplied')).toBe(true);
    expect(has(problems, 'arm "hook on" does not say how its pilot shows the judge passes')).toBe(true);
  });

  test("plain, comma and k dollar figures parse; a glued unit fails closed", () => {
    const row = (budget: string, cap: string) => check(prereg(swap("| $300 | $30 |", "| " + budget + " | " + cap + " |")));
    expect(row("$700", "$700")).toEqual([PREREG + ': practice 3: arm "no gstack" pilot cap $700 is more than a tenth of its budget $700']);
    expect(row("$1,200", "$1.2k")).toEqual([PREREG + ': practice 3: arm "no gstack" pilot cap $1200 is more than a tenth of its budget $1200']);
    expect(row("$300USD", "$30")).toEqual([PREREG + ': practice 3: arm "no gstack" needs its budget and pilot cap in dollars, such as $400 and $40']);
  });

  test("a pilot row with the wrong number of cells fails", () => {
    const problems = check(prereg(swap("| $300 | $30 |", "| $300 |")));
    expect(has(problems, 'pilot row "no gstack | $300 |')).toBe(true);
  });
});

describe("practice 5: the judge check", () => {
  const noJudge = swap(/Judge: openai[\s\S]*?Label notes: blind to arm\n/, "Judge: none\n").replaceAll("10 pilot outputs hand-labelled; the judge agrees on this arm", "none");

  test("a plan with no model judge passes with Judge: none", () => {
    expect(check(prereg(noJudge))).toEqual([]);
  });

  test("a bare, dash or n/a judge line fails", () => {
    for (const line of ["Judge:", "Judge: -", "Judge: n/a"]) {
      const problems = check(prereg(noJudge.replace("Judge: none", line)));
      expect(problems).toEqual([PREREG + ': practice 5: "Judge:" line is empty; write "Judge: none" or "<lab>/<model> scores <lab>/<model>" (wiki/README.md, Eval plans and results, gives the format)']);
    }
  });

  test("a prereg with no judge check section fails", () => {
    const problems = check(prereg(swap(/## Judge check\n[\s\S]*?(?=## Interim look)/, "")));
    expect(has(problems, 'practice 5: no "## Judge check" section')).toBe(true);
  });

  test("a judge from the same family as the model it scores fails", () => {
    const problems = check(prereg(swap("Judge: openai/gpt-6-astra scores", "Judge: anthropic/claude-opus-5-5 scores")));
    expect(has(problems, 'practice 5: judge "anthropic/claude-opus-5-5" is from the same model family as "anthropic/claude-opus-5-5"')).toBe(true);
  });

  test("a label count written with a thousands comma is read whole", () => {
    expect(check(prereg(swap("Labelled outputs: 40", "Labelled outputs: 1,000")))).toEqual([]);
  });

  test("fewer than 40 labels, a kappa under 0.6 or pooled errors fail", () => {
    const problems = check(prereg(swap("Labelled outputs: 40\nKappa at least: 0.6\nErrors read: per arm", "Labelled outputs: 39\nKappa at least: 0.5\nErrors read: pooled")));
    expect(problems.filter((p) => p.includes("practice 5"))).toHaveLength(3);
  });

  test("a plan dated 2026-11-22 or later needs 100 labels: 40 fails and 100 passes", () => {
    const id = "2026-11-22-geva-9-hook-prereg";
    expect(check(prereg(PASSING_PREREG, id))).toEqual([
      "wiki/plans/" + id + '.md: practice 5: "Labelled outputs:" must give at least 100 labelled outputs for the judge check, because the plan is dated 2026-11-22 or later (plans dated earlier need 40) (wiki/README.md, Eval plans and results, gives the format)',
    ]);
    expect(has(check(prereg(swap("Labelled outputs: 40", "Labelled outputs: 99"), id)), "at least 100 labelled outputs")).toBe(true);
    expect(check(prereg(swap("Labelled outputs: 40", "Labelled outputs: 100"), id))).toEqual([]);
    expect(check(prereg(swap("Labelled outputs: 40", "Labelled outputs: 100"), "2026-12-01-geva-9-hook-prereg"))).toEqual([]);
  });

  test("a plan dated 2026-11-26 or later needs one Labels by line that says only people, construction or rule", () => {
    const id = "2026-11-26-geva-9-hook-prereg";
    const later = (from: string, to: string) => check(prereg(swap(from, to).replace("Labelled outputs: 40", "Labelled outputs: 100"), id));
    const message = "wiki/plans/" + id + '.md: practice 5: write one "Labels by:" line that says only people, construction (each label is fixed by how its item was built), rule (a deterministic rule computes it), panel (the R131 model panel, with its "Panel:" and "Panel vote:" lines), or for code labels the bare model id of the third-model labeller (gemini-4-neon, or grok-4.7 or kimi-k3.1-pro where wiki/README.md allows), and put any detail on a "Label notes:" line; other labels a model made, settled or agreed on are not a label set (wiki/README.md, Eval plans and results, gives the format)';
    expect(later("Labels by: people\n", "")).toEqual([message]);
    for (const line of ["Labels by:", "Labels by: people, blind to arm", "Labels by: people, final ties settled by particle-ai/particle-1", "Labels by: people and rule", "Labels by: peoples", "Labels by: models", "Labels by: people\nLabels by: rule", "Labels by: google/gemini-4-neon", "Labels by: gemini-4-argon", "Labels by: gemini-4-neon, blind", "Labels by: neon", "Labels by: x-ai/grok-4.7", "Labels by: moonshotai/kimi-k3.1-pro", "Labels by: kimi"]) {
      expect(later("Labels by: people", line)).toEqual([message]);
    }
    for (const line of ["Labels by: People", "Labels by: construction", "Labels by: rule", "Labels by: people.", "- Labels by: people", "**Labels by:** people", "**Labels by**: `people`"]) {
      expect(later("Labels by: people", line)).toEqual([]);
    }
    expect(later("Label notes: blind to arm", "Label notes: blinded to model identity and arm, 2/3 majority, see [the rubric](./rubric.md)")).toEqual([]);
  });

  test("code labels by a third model name it by its bare id, say they are code, and come from a family outside the judge check", () => {
    const id = "2026-11-26-geva-9-hook-prereg";
    const H = " (wiki/README.md, Eval plans and results, gives the format)";
    const P = "wiki/plans/" + id + ".md: practice 5: ";
    const kind = P + 'a model labeller needs one "Label kind: code" line; labels for anything other than code come from people' + H;
    const lab = (by: string) => P + '"Labels by: ' + by + '" needs a judge and scored models from other labs; a Gemini judge is checked with grok-4.7 or kimi-k3.1-pro, and a Gemini model under test goes to the Captain' + H;
    const note = (by: string) => P + '"Labels by: ' + by + '" needs one "Label fallback:" line, "judge <the Gemini judge\'s model id>" or "anchor-run <run id> failed" for a failed gemini-4-neon known-answer anchor run' + H;
    const fb = (v: string) => "Label notes: blind to arm\nLabel fallback: " + v;
    const judge = "Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5";
    const run = (j: string, by: string, notes = "Label notes: blind to arm", k = "Label kind: code\n") =>
      check(prereg(PASSING_PREREG.replace(judge, j).replace("Labels by: people\n", by + "\n" + k).replace("Label notes: blind to arm", notes).replace("Labelled outputs: 40", "Labelled outputs: 100"), id));
    for (const by of ["Labels by: gemini-4-neon", "Labels by: Gemini-4-Neon", "Labels by: `gemini-4-neon`", "**Labels by:** gemini-4-neon."]) {
      expect(run(judge, by)).toEqual([]);
    }
    expect(run(judge, "Labels by: gemini-4-neon", "Label notes: blind to arm", "")).toEqual([kind]);
    expect(run(judge, "Labels by: gemini-4-neon", "Label notes: blind to arm", "Label kind: prose\n")).toEqual([kind]);
    expect(run(judge, "Labels by: gemini-4-neon", "Label notes: blind to arm", "Label kind: code\nLabel kind: code\n")).toEqual([kind]);
    expect(run(judge, "Labels by: gemini-4-neon", "Label notes: blind to arm", "Label kind: `code`\n")).toEqual([]);
    expect(run("Judge: google/gemini-4-carbon scores anthropic/claude-opus-5-5", "Labels by: gemini-4-neon")).toEqual([lab("gemini-4-neon")]);
    expect(run("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5, google/gemini-4-carbon", "Labels by: gemini-4-neon")).toEqual([lab("gemini-4-neon")]);
    expect(run("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5\nJudge: anthropic/claude-opus-5-5 scores openai/gpt-6.2-sol", "Labels by: gemini-4-neon")).toEqual([]);
    const gem = "Judge: google/gemini-4-carbon scores anthropic/claude-opus-5-5";
    for (const by of ["grok-4.7", "kimi-k3.1-pro"]) {
      expect(run(gem, "Labels by: " + by, fb("judge gemini-4-carbon"))).toEqual([]);
      expect(run("Judge: openrouter/google/gemini-4-carbon scores anthropic/claude-opus-5-5", "Labels by: " + by, fb("judge gemini-4-carbon"))).toEqual([]);
      expect(run(judge, "Labels by: " + by, fb("anchor-run neon-2026-11-25 failed"))).toEqual([]);
      expect(run(gem, "Labels by: " + by)).toEqual([note(by)]);
      expect(run(judge, "Labels by: " + by)).toEqual([note(by)]);
      expect(run(judge, "Labels by: " + by, fb("judge gemini-4-carbon"))).toEqual([note(by)]);
      expect(run(gem, "Labels by: " + by, "Label notes: checks the gemini-4-carbon judge")).toEqual([note(by)]);
    }
    for (const v of ["judge", "judge gemini-4-carbon judge", "anchor-run neon failed", "anchor-run 7", "anchor-run 7 passed", "the gemini-4-carbon judge", "judge gemini-4-carbon\nLabel fallback: anchor-run 7 failed"]) {
      expect(run(gem, "Labels by: grok-4.7", fb(v))).toEqual([note("grok-4.7")]);
    }
    expect(run("Judge: google/gemma-4 scores anthropic/claude-opus-5-5", "Labels by: grok-4.7", fb("judge gemma-4"))).toEqual([note("grok-4.7")]);
    expect(run("Judge: google/gemini-4-carbon:high scores anthropic/claude-opus-5-5", "Labels by: grok-4.7", fb("judge gemini-4-carbon"))).toEqual([]);
    expect(run(gem, "Labels by: grok-4.7", fb("Judge Gemini-4-Carbon."))).toEqual([]);
    expect(check(prereg(PASSING_PREREG.replace("Labels by: people\n", "**Labels by:** grok-4.7\n**Label kind:** code\n**Label fallback:** `anchor-run neon-2026-11-25 failed`\n").replace("Labelled outputs: 40", "Labelled outputs: 100"), id))).toEqual([]);
    expect(run("Judge: google/gemini-4-carbon scores x-ai/grok-4.7", "Labels by: grok-4.7", fb("judge gemini-4-carbon"))).toEqual([lab("grok-4.7")]);
    expect(run("Judge: google/gemini-4-carbon scores xai/grok-4.7", "Labels by: grok-4.7", fb("judge gemini-4-carbon"))).toEqual([lab("grok-4.7")]);
    expect(run("Judge: google/gemini-4-carbon scores moonshotai/kimi-k3.1-pro", "Labels by: kimi-k3.1-pro", fb("judge gemini-4-carbon"))).toEqual([lab("kimi-k3.1-pro")]);
    expect(check(prereg(swap("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", "Judge: x-ai/grok-4.7 scores xai/grok-4.6")))).toEqual([
      PREREG + ': practice 5: judge "x-ai/grok-4.7" is from the same model family as "xai/grok-4.6" it scores; use a judge from another lab',
    ]);
  });

  test("a plan dated before 2026-11-26 may leave the Labels by line out, but a line it has follows the same rule", () => {
    const message = PREREG + ': practice 5: write one "Labels by:" line that says only people, construction (each label is fixed by how its item was built), rule (a deterministic rule computes it), panel (the R131 model panel, with its "Panel:" and "Panel vote:" lines), or for code labels the bare model id of the third-model labeller (gemini-4-neon, or grok-4.7 or kimi-k3.1-pro where wiki/README.md allows), and put any detail on a "Label notes:" line; other labels a model made, settled or agreed on are not a label set (wiki/README.md, Eval plans and results, gives the format)';
    expect(check(prereg(swap("Labels by: people\n", "")))).toEqual([]);
    expect(check(prereg(PASSING_PREREG))).toEqual([]);
    for (const line of ["Labels by: people, settled by a model", "Labels by: two models agreeing", "Labels by: peo_ple", "Labels by: people\nLabels by: rule"]) {
      expect(check(prereg(swap("Labels by: people", line)))).toEqual([message]);
    }
  });

  test("an R131 model panel labels when it is the four-model roster less the judge, votes by majority and labels the plan's floor", () => {
    const id = "2026-11-29-geva-9-hook-prereg";
    const H = " (wiki/README.md, Eval plans and results, gives the format)";
    const P = "wiki/plans/" + id + ".md: practice 5: ";
    const roster = "gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5";
    const members = (want: string) => P + '"Labels by: panel" needs one "Panel:" line naming exactly ' + want + ", the R131 panel (" + roster + ") less the judge's own model" + H;
    const vote = P + '"Labels by: panel" needs one "Panel vote: majority" line' + H;
    const astra = "Judge: openai/gpt-6.2-astra scores anthropic/claude-opus-5-5";
    const opus = "Judge: anthropic/claude-opus-5-5 scores openai/gpt-6.2-sol";
    const run = (j: string, lines: string, labels = "100", date = id) =>
      check(prereg(PASSING_PREREG.replace("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", j).replace("Labels by: people\n", lines).replace("Labelled outputs: 40", "Labelled outputs: " + labels), date));
    const panel = (list: string, v = "Panel vote: majority\n") => "Labels by: panel\nPanel: " + list + "\n" + v;

    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"))).toEqual([]);
    expect(run(astra, "**Labels by:** `panel`\n**Panel:** `claude-opus-5-5, Gemini-4-Neon, gemini-4-carbon`.\n**Panel vote:** majority\n")).toEqual([]);
    expect(run("Judge: openai/gpt-6.2-astra:high scores anthropic/claude-opus-5-5", panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"))).toEqual([]);
    expect(run(opus, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra"))).toEqual([]);
    expect(run("Judge: openrouter/anthropic/claude-opus-5.5 scores openai/gpt-6.2-sol", panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra"))).toEqual([]);
    expect(run("Judge: openrouter/anthropic/claude-opus-5.5 scores openai/gpt-6.2-sol", panel(roster))).toEqual([members("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra")]);
    expect(run("Judge: x-ai/grok-4.7 scores anthropic/claude-opus-5-5", panel(roster))).toEqual([]);

    expect(run(astra, panel(roster))).toEqual([members("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")]);
    expect(run(opus, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"))).toEqual([members("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra")]);
    for (const list of ["gemini-4-neon, gemini-4-argon, claude-opus-5-5", "gemini-4-neon, grok-4.7, claude-opus-5-5", "gemini-4-neon, claude-opus-5-5", "gemini-4-neon, gemini-4-neon, claude-opus-5-5", "google/gemini-4-neon, google/gemini-4-carbon, anthropic/claude-opus-5-5", "gemini-4-neon and gemini-4-carbon and claude-opus-5-5"]) {
      expect(run(astra, panel(list))).toEqual([members("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")]);
    }
    expect(run(astra, "Labels by: panel\nPanel vote: majority\n")).toEqual([members("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5") + "Panel: gemini-4-neon, gemini-4-carbon, claude-opus-5-5\n")).toEqual([members("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")]);

    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5", ""))).toEqual([vote]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5", "Panel vote: unanimous\n"))).toEqual([vote]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5", "Panel vote: family-weighted majority\n"))).toEqual([]);
    const r138Id = "2026-11-30-geva-9-hook-prereg";
    const r138Vote = "wiki/plans/" + r138Id + '.md: practice 5: "Labels by: panel" needs one "Panel vote: family-weighted majority" line (R138, 1.0 vote per provider family; plans dated before 2026-11-30 may use "Panel vote: majority")' + H;
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5", "Panel vote: family-weighted majority\n"), "100", r138Id)).toEqual([]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5", "Panel vote: majority\n"), "100", r138Id)).toEqual([r138Vote]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5", ""), "100", r138Id)).toEqual([r138Vote]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"), "99")).toEqual([
      P + '"Labelled outputs:" must give at least 100 labelled outputs for the judge check, because the plan is dated 2026-11-22 or later (plans dated earlier need 40)' + H,
    ]);
    const early = "2026-11-21-geva-9-hook-prereg";
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"), "40", early)).toEqual([]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"), "39", early)).toEqual([
      "wiki/plans/" + early + '.md: practice 5: "Labelled outputs:" must give at least 40 labelled outputs for the judge check, because the plan is dated before 2026-11-22 (plans dated 2026-11-22 or later need 100)' + H,
    ]);
    expect(run(astra + "\n" + opus, panel("gemini-4-neon, gemini-4-carbon"))).toEqual([P + '"Labels by: panel" needs at least three panel members once each judge sits out; use a judge from outside the panel, or label with people' + H]);
    for (const j of ["Judge: anthropic/claude-opus-5-5-20261101 scores openai/gpt-6.2-sol", "Judge: openrouter/anthropic/claude-opus-5.5-preview scores openai/gpt-6.2-sol"]) {
      expect(run(j, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra"))).toEqual([]);
      expect(run(j, panel(roster))).toEqual([members("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra")]);
    }
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5.5"))).toEqual([]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5-20261101"))).toEqual([members("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")]);
    expect(run("Judge: openai/gpt-6.2-astra-mini scores anthropic/claude-opus-5-5", panel(roster))).toEqual([P + 'judge "gpt-6-2-astra-mini" has an id that starts with panel member gpt-6.2-astra\'s but is not that model or a dated or tagged id of it; name the judge by its exact model id' + H]);
    expect(run("Judge: google/gemini-4-neon-001 scores anthropic/claude-opus-5-5", panel("gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5"))).toEqual([]);
    expect(run("Judge: anthropic/claude-opus-5-5-2026-11-01-preview scores openai/gpt-6.2-sol", panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra"))).toEqual([]);
    const second = "\n## Judge check\n\nJudge: anthropic/claude-opus-5-5 scores openai/gpt-6.2-sol\nLabelled outputs: 100\nKappa at least: 0.6\nErrors read: per arm\nLabels by: people\n\n## Interim look";
    expect(check(prereg(PASSING_PREREG.replace("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", astra).replace("Labels by: people\n", panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")).replace("Labelled outputs: 40", "Labelled outputs: 100").replace("\n## Interim look", second), id))).toEqual([
      P + '"Labels by: panel" needs one "## Judge check" section; a second judge needs its own preregistration or a judge from outside the panel' + H,
    ]);
    const onlyOne = P + '"Labels by: panel" needs one "## Judge check" section; a second judge needs its own preregistration or a judge from outside the panel' + H;
    const panelSecond = "\n## Judge check\n\nJudge: openai/gpt-6.2-astra scores anthropic/claude-opus-5-5\nLabelled outputs: 100\nKappa at least: 0.6\nErrors read: per arm\nLabels by: panel\nPanel: gemini-4-neon, gemini-4-neon, gemini-4-neon\nPanel vote: majority\n\n## Interim look";
    const peopleFirst = PASSING_PREREG.replace("Labelled outputs: 40", "Labelled outputs: 100");
    expect(check(prereg(peopleFirst.replace("\n## Interim look", panelSecond), id))).toEqual([onlyOne]);
    expect(check(prereg(peopleFirst.replace("\n## Interim look", panelSecond.replace("\n## Judge check\n", "\n## Judge check ##\n")), id))).toEqual([onlyOne]);
    expect(check(prereg(peopleFirst.replace("## Judge check", "## Judge check ##"), id))).toEqual([]);
    expect(check(prereg(peopleFirst.replace("\n## Interim look", panelSecond.replace("Labels by: panel", "Labels by:\tpanel\t")), id))).toEqual([onlyOne]);
  });

  test("amended R138 (2026-12-01+) requires family-level judge exclusion, >=3 distinct provider families via backups, and optional Panel exclude", () => {
    const id = "2026-12-01-geva-9-hook-prereg";
    const run = (j: string, lines: string, labels = "100") =>
      check(prereg(PASSING_PREREG.replace("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", j).replace("Labels by: people\n", lines).replace("Labelled outputs: 40", "Labelled outputs: " + labels), id));
    const panel = (list: string, extra = "") => "Labels by: panel\nPanel: " + list + "\n" + extra + "Panel vote: family-weighted majority\n";
    const astra = "Judge: openai/gpt-6.2-astra scores anthropic/claude-opus-5-5";
    const opus = "Judge: anthropic/claude-opus-5-5 scores openai/gpt-6.2-sol";
    const neon = "Judge: google/gemini-4-neon scores anthropic/claude-opus-5-5";
    const carbon = "Judge: google/gemini-4-carbon scores anthropic/claude-opus-5-5";
    const grok = "Judge: x-ai/grok-4.7 scores anthropic/claude-opus-5-5";

    // Astra judge: old 2-family panel fails; deterministic priority backup (Grok 4.7) passes, while skipping ahead to DeepSeek/Muse without Panel exclude fails (matches seatVoters).
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5")), "covering at least three distinct provider families")).toBe(true);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7"))).toEqual([]);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4-7"))).toEqual([]);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, deepseek-v4-pro")), "naming exactly gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7")).toBe(true);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, muse-spark-1.3")), "naming exactly gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7")).toBe(true);
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, deepseek-v4-pro", "Panel exclude: x-ai\n"))).toEqual([]);
    // Adding two backups when only 1 is needed or seating an unapproved backup fails.
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7, muse-spark-1.3")), "covering at least three distinct provider families")).toBe(true);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, kimi-k3.1-pro")), "covering at least three distinct provider families")).toBe(true);
    // Price-table judge ids, empty slash segments, and mistyped provider labs for panel models are rejected.
    expect(has(run("Judge: openrouter:google/gemini-4-neon scores anthropic/claude-opus-5-5", panel("gpt-6.2-astra, claude-opus-5-5, grok-4.7")), "not a price id")).toBe(true);
    for (const badSlash of [
      "Judge: openrouter//google/gemini-4-neon scores anthropic/claude-opus-5-5",
      "Judge: /google/gemini-4-neon scores anthropic/claude-opus-5-5",
      "Judge: google//gemini-4-neon scores anthropic/claude-opus-5-5",
      "Judge: openrouter/google//gemini-4-neon scores anthropic/claude-opus-5-5",
      "Judge: openrouter/google/ scores anthropic/claude-opus-5-5",
      "Judge: google/gemini-4-neon/ scores anthropic/claude-opus-5-5",
    ]) {
      expect(has(run(badSlash, panel("gpt-6.2-astra, claude-opus-5-5, grok-4.7")), "not a price id")).toBe(true);
    }
    expect(run("Judge: openrouter/google/gemini-4-neon scores anthropic/claude-opus-5-5", panel("gpt-6.2-astra, claude-opus-5-5, grok-4.7"))).toEqual([]);
    expect(has(run("Judge: gooogle/gemini-4-neon scores anthropic/claude-opus-5-5", panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5")), "whose provider lab is google, not gooogle")).toBe(true);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, grok-4.7, deepseek-v4-pro", "Panel exclude: openrouter//anthropic/claude-opus-5-5\n")), "known panel provider families")).toBe(true);

    // Strict regime split: pre-2026-12-01 plans without Panel exclude enforce the legacy R131 panel (never accepting amended rosters silently).
    const preId = "2026-11-30-geva-9-hook-prereg";
    const runPre = (j: string, lines: string) =>
      check(prereg(PASSING_PREREG.replace("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", j).replace("Labels by: people\n", lines).replace("Labelled outputs: 40", "Labelled outputs: 100"), preId));
    expect(runPre(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5"))).toEqual([]);
    expect(has(runPre(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7")), "the R131 panel")).toBe(true);
    expect(runPre(astra, panel("gemini-4-neon, gemini-4-carbon, grok-4.7, deepseek-v4-pro", "Panel exclude: anthropic\n"))).toEqual([]);

    // Opus judge: 3 families with backup passes; old 2-family fails.
    expect(run(opus, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, grok-4.7"))).toEqual([]);
    expect(has(run(opus, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra")), "covering at least three distinct provider families")).toBe(true);

    // Neon and Carbon judges: sibling Google model is excluded; Astra + Opus + backup passes, Google-on-Google fails.
    expect(run(neon, panel("gpt-6.2-astra, claude-opus-5-5, grok-4.7"))).toEqual([]);
    expect(run(carbon, panel("gpt-6.2-astra, claude-opus-5-5, grok-4.7"))).toEqual([]);
    expect(has(run(neon, panel("gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5")), "covering at least three distinct provider families")).toBe(true);
    expect(has(run(carbon, panel("gemini-4-neon, gpt-6.2-astra, claude-opus-5-5")), "covering at least three distinct provider families")).toBe(true);

    // Grok judge: all 4 core models already span 3 families; extra backup fails.
    expect(run(grok, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5"))).toEqual([]);
    expect(has(run(grok, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5, muse-spark-1.3")), "covering at least three distinct provider families")).toBe(true);

    // Optional Panel exclude: Astra judge excluding anthropic seats 2 backups; Neon judge excluding anthropic, openai seats all 3 backups.
    expect(run(astra, panel("gemini-4-neon, gemini-4-carbon, grok-4.7, deepseek-v4-pro", "Panel exclude: anthropic\n"))).toEqual([]);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7", "Panel exclude: anthropic\n")), "covering at least three distinct provider families")).toBe(true);
    expect(run(neon, panel("grok-4.7, deepseek-v4-pro, muse-spark-1.3", "Panel exclude: anthropic, openai\n"))).toEqual([]);

    // Over-excluding leaves <3 families; malformed or duplicate Panel exclude fails.
    expect(has(run(astra, panel("deepseek-v4-pro, muse-spark-1.3", "Panel exclude: anthropic, google, x-ai\n")), "at least three distinct provider families once excluded families sit out")).toBe(true);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, grok-4.7, deepseek-v4-pro", "Panel exclude: anthropic\nPanel exclude: google\n")), "may appear at most once")).toBe(true);
    expect(has(run(astra, panel("gemini-4-neon, gemini-4-carbon, grok-4.7, deepseek-v4-pro", "Panel exclude: bad lab\n")), "known panel provider families")).toBe(true);
    expect(has(run(grok, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5", "Panel exclude: gemini\n")), "known panel provider families")).toBe(true);
  });

  test("active frontier panel (2026-12-11+) requires gpt-6.3-astra and rejects gpt-6.2-astra while preserving Carbon and non-OpenAI seats", () => {
    expect(WIKI_ASTRA_63_FROM).toBe(ROSTER_ASTRA_63_FROM);
    const id = "2026-12-11-geva-9-hook-prereg";
    const run = (j: string, lines: string) =>
      check(prereg(PASSING_PREREG.replace("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", j).replace("Labels by: people\n", lines).replace("Labelled outputs: 40", "Labelled outputs: 100"), id));
    const panel = (list: string, extra = "") => "Labels by: panel\nPanel: " + list + "\n" + extra + "Panel vote: family-weighted majority\n";
    const astra63 = "Judge: openai/gpt-6.3-astra scores anthropic/claude-opus-5-5";
    const opus = "Judge: anthropic/claude-opus-5-5 scores openai/gpt-6.2-sol";
    const neon = "Judge: google/gemini-4-neon scores anthropic/claude-opus-5-5";
    const grok = "Judge: x-ai/grok-4.7 scores anthropic/claude-opus-5-5";

    expect(run(astra63, panel("gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7"))).toEqual([]);
    expect(run(opus, panel("gemini-4-neon, gemini-4-carbon, gpt-6.3-astra, grok-4.7"))).toEqual([]);
    expect(run(neon, panel("gpt-6.3-astra, claude-opus-5-5, grok-4.7"))).toEqual([]);
    expect(run(grok, panel("gemini-4-neon, gemini-4-carbon, gpt-6.3-astra, claude-opus-5-5"))).toEqual([]);
    // Rejects stale gpt-6.2-astra on new 2026-12-11+ plans and wrong-lab gpt-6.3-astra judge ids
    expect(has(run(opus, panel("gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, grok-4.7")), "naming exactly gemini-4-neon, gemini-4-carbon, gpt-6.3-astra, grok-4.7")).toBe(true);
    expect(has(run(neon, panel("gpt-6.2-astra, claude-opus-5-5, grok-4.7")), "naming exactly gpt-6.3-astra, claude-opus-5-5, grok-4.7")).toBe(true);
    expect(has(run("Judge: google/gpt-6.3-astra scores anthropic/claude-opus-5-5", panel("gpt-6.3-astra, claude-opus-5-5, grok-4.7")), "whose provider lab is openai, not google")).toBe(true);
  });

  test("plans dated 2026-12-24 or later seat claude-opus-5-6, and earlier ones keep claude-opus-5-5", () => {
    expect(WIKI_OPUS_56_FROM).toBe(ROSTER_OPUS_56_FROM);
    const run = (day: string, opus: string) =>
      check(prereg(PASSING_PREREG.replace("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", "Judge: google/gemini-4-neon scores anthropic/claude-opus-5-6").replace("Labels by: people\n", "Labels by: panel\nPanel: gpt-6.3-astra, " + opus + ", grok-4.7\nPanel vote: family-weighted majority\n").replace("Labelled outputs: 40", "Labelled outputs: 100"), day + "-geva-9-hook-prereg"));
    expect(run("2026-12-23", "claude-opus-5-5")).toEqual([]);
    expect(has(run("2026-12-23", "claude-opus-5-6"), "naming exactly gpt-6.3-astra, claude-opus-5-5, grok-4.7")).toBe(true);
    expect(run("2026-12-24", "claude-opus-5-6")).toEqual([]);
    expect(has(run("2026-12-24", "claude-opus-5-5"), "naming exactly gpt-6.3-astra, claude-opus-5-6, grok-4.7")).toBe(true);
  });

  test("ad-hoc or same-family model agreement is still not a label set", () => {
    const id = "2026-11-29-geva-9-hook-prereg";
    const generic = "wiki/plans/" + id + '.md: practice 5: write one "Labels by:" line that says only people, construction (each label is fixed by how its item was built), rule (a deterministic rule computes it), panel (the R131 model panel, with its "Panel:" and "Panel vote:" lines), or for code labels the bare model id of the third-model labeller (gemini-4-neon, or grok-4.7 or kimi-k3.1-pro where wiki/README.md allows), and put any detail on a "Label notes:" line; other labels a model made, settled or agreed on are not a label set (wiki/README.md, Eval plans and results, gives the format)';
    const run = (lines: string) => check(prereg(PASSING_PREREG.replace("Labels by: people\n", lines).replace("Labelled outputs: 40", "Labelled outputs: 100"), id));
    for (const by of ["Labels by: gemini-4-neon and gpt-6.2-astra agreeing", "Labels by: two models agreeing", "Labels by: model panel", "Labels by: panel of gemini-4-neon, gemini-4-carbon", "Labels by: panel\nLabels by: people"]) {
      expect(run(by + "\nPanel: gemini-4-neon, gemini-4-carbon, claude-opus-5-5\nPanel vote: majority\n")).toEqual([generic]);
    }
    expect(run("Labels by: panel\nPanel: gemini-4-neon, gemini-4-carbon\nPanel vote: majority\n")).toEqual([
      "wiki/plans/" + id + '.md: practice 5: "Labels by: panel" needs one "Panel:" line naming exactly gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5, the R131 panel (gemini-4-neon, gemini-4-carbon, gpt-6.2-astra, claude-opus-5-5) less the judge\'s own model (wiki/README.md, Eval plans and results, gives the format)',
    ]);
  });

  test("a plan already on the base branch keeps its pre-R131 labels unchecked", () => {
    const old = PASSING_PREREG.replace("Labels by: people", "Labels by: two models agreeing").replace("Labelled outputs: 40", "Labelled outputs: 12");
    const text = post(PREREG_ID, "plan", old, "Preregistration: does the hook help?");
    expect(check({ [PREREG]: text }, new Map([[PREREG, Buffer.from(text)]]))).toEqual([]);
    expect(check({ [PREREG]: text }).length).toBeGreaterThan(0);
  });

  test("a plan with no model judge needs no label line", () => {
    expect(check(prereg(noJudge))).toEqual([]);
  });

  test("a plan dated 2026-11-21 keeps the 40-label floor", () => {
    const id = "2026-11-21-geva-9-hook-prereg";
    expect(check(prereg(PASSING_PREREG, id))).toEqual([]);
    expect(check(prereg(swap("Labelled outputs: 40", "Labelled outputs: 39"), id))).toEqual([
      "wiki/plans/" + id + '.md: practice 5: "Labelled outputs:" must give at least 40 labelled outputs for the judge check, because the plan is dated before 2026-11-22 (plans dated 2026-11-22 or later need 100) (wiki/README.md, Eval plans and results, gives the format)',
    ]);
  });
});

describe("practice 6: one planned look above $500 paid", () => {
  test("a run planned at $500 paid or less needs no look", () => {
    expect(check(prereg(swap(/Planned paid spend: \$700\n[\s\S]*$/, "Planned paid spend: $500\nLook: none, at or under $500\n")))).toEqual([]);
  });

  test("a planned spend written with a k suffix is read in thousands and needs the look", () => {
    const problems = check(prereg(swap(/Planned paid spend: \$700\n[\s\S]*$/, "Planned paid spend: $1.2k\n")));
    expect(has(problems, 'practice 6: a run planned above $500 paid needs "At: half the units')).toBe(true);
  });

  test("a spend with a unit glued on or spelled out fails closed", () => {
    for (const spend of ["$700USD", "$1.2kUSD", "$1.5 million"]) {
      const problems = check(prereg(swap(/Planned paid spend: \$700\n[\s\S]*$/, "Planned paid spend: " + spend + "\n")));
      expect(has(problems, 'practice 6: "## Interim look" needs "Planned paid spend: $<n>"')).toBe(true);
    }
  });

  test("a prereg with no interim look section fails", () => {
    const problems = check(prereg(swap(/## Interim look\n[\s\S]*$/, "")));
    expect(has(problems, 'practice 6: no "## Interim look" section')).toBe(true);
  });

  test("a run above $500 paid with no half-way look, bounds or ban on other looks fails", () => {
    const problems = check(prereg(swap(/At: [\s\S]*$/, "At: when it looks good\nOther looks: weekly\n")));
    expect(problems.filter((p) => p.includes("practice 6"))).toHaveLength(3);
  });
});

describe("which posts are checked", () => {
  test("a plan titled Preregistration is checked whatever its id", () => {
    const problems = check(prereg("# Plan\n", "2026-11-20-geva-9-hook-plan"));
    expect(problems.filter((p) => p.includes("practice"))).toHaveLength(4);
    expect(check(prereg(PASSING_PREREG, "2026-11-20-geva-9-hook-plan"))).toEqual([]);
  });

  test("a wiki/board post titled Preregistration must carry -prereg in its id, even without a base", () => {
    const id = "2026-11-20-geva-9-hook-ablation";
    const file = "wiki/board/" + id + ".md";
    const bundle = "wiki/board/" + id + "/README.md";
    const expected = 'a preregistration in wiki/board/ must have an id ending in -prereg (or -prereg-v2 / -prereg-2), or live in wiki/plans/';
    expect(check({ [file]: post(id, "decision", PASSING_PREREG, "Preregistration for the sample") })).toEqual([file + ": " + expected]);
    expect(check({ [file]: post(id, "decision", PASSING_PREREG, "Preregistration for the sample") }, null)).toEqual([file + ": " + expected]);
    expect(check({ [bundle]: post(id, "decision", PASSING_PREREG, "Preregistration for the sample") })).toEqual([bundle + ": " + expected]);

    const quickId = "2026-11-20-geva-9-hook-quick-look";
    expect(check({ ["wiki/board/" + quickId + ".md"]: post(quickId, "decision", PASSING_QUICK, "Preregistration for a quick look") })).toEqual([
      "wiki/board/" + quickId + ".md: " + expected,
    ]);

    const withSuffix = "2026-11-20-geva-9-hook-ablation-prereg";
    expect(check({ ["wiki/board/" + withSuffix + ".md"]: post(withSuffix, "decision", PASSING_PREREG, "Preregistration for the sample") })).toEqual([]);
    const withV2 = "2026-11-20-geva-9-hook-ablation-prereg-v2";
    expect(check({ ["wiki/board/" + withV2 + ".md"]: post(withV2, "decision", PASSING_PREREG, "Preregistration for the sample") })).toEqual([]);
    expect(check({ [RESULTS]: post(RESULTS_ID, "finding", PASSING_RESULTS, "Preregistration outcome summary") })).toEqual([]);
    expect(check({ [file]: post(id, "decision", "# Decision\n", "New preregistrations check a model judge") })).toEqual([]);
  });

  test("an amendment that is not a preregistration is not checked", () => {
    expect(check(prereg("# Amendment\n", "2026-11-20-geva-9-hook-prereg-addendum", "Addendum 1 to the hook preregistration"))).toEqual([]);
  });
});

describe("code fences", () => {
  test("a fenced copy of the template does not count as the plan", () => {
    for (const fence of ["```", "~~~"]) {
      const problems = check(prereg("# Plan\n\nThis is only an example, not the plan.\n\n" + fence + "markdown\n" + PASSING_PREREG + fence + "\n"));
      expect(problems.filter((p) => p.includes("practice"))).toHaveLength(4);
    }
  });

  test("a heading-like comment inside a fence does not end the section around it", () => {
    expect(check(prereg(swap("## Pilots\n", "## Pilots\n\n```bash\n# run the pilot\n```\n")))).toEqual([]);
  });

  test("a line opening with an inline code span is prose, not a fence", () => {
    const problems = check(prereg(swap("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5\n", "Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5\n```inline``` code opens this prose line\nJudge: anthropic/claude-opus-5-5 scores anthropic/claude-sonnet-5-5\n")));
    expect(has(problems, 'practice 5: judge "anthropic/claude-opus-5-5" is from the same model family')).toBe(true);
  });

  test("a fenced results line does not count", () => {
    const problems = check({ [RESULTS]: post(RESULTS_ID, "finding", "# Results\n\n```\n" + PASSING_RESULTS + "```\n") });
    expect(has(problems, "practice 12")).toBe(true);
  });
});

describe("the quick-look exemption", () => {
  test("a quick look with its three-line plan passes without the prereg sections", () => {
    expect(check({ [QUICK]: post(QUICK_ID, "plan", PASSING_QUICK) })).toEqual([]);
  });

  test("a quick look missing its stop rule fails", () => {
    const problems = check({ [QUICK]: post(QUICK_ID, "plan", PASSING_QUICK.replace(/Stop rule:[^\n]*\n/, "")) });
    expect(problems).toEqual([QUICK + ': quick look: "Stop rule:" line is missing or empty (wiki/README.md, Eval plans and results, gives the format)']);
  });

  test("a quick look above $100 or longer than a day is not exempt", () => {
    const problems = check({ [QUICK]: post(QUICK_ID, "plan", PASSING_QUICK.replace("Paid cap: $60", "Paid cap: $150").replace("Days: 1", "Days: 3")) });
    expect(has(problems, "paid cap $150 is above $100")).toBe(true);
    expect(has(problems, "3 days is longer than one day")).toBe(true);
  });
});

describe("practice 12: the results line", () => {
  test("a results page with its call line passes", () => {
    expect(check({ [RESULTS]: post(RESULTS_ID, "finding", PASSING_RESULTS) })).toEqual([]);
  });

  test("a call of none passes", () => {
    expect(check({ [RESULTS]: post(RESULTS_ID, "finding", "Call settled: none\n") })).toEqual([]);
  });

  test("a results page titled Quick look is checked as a results page", () => {
    const quickResults = (body: string) => ({ [RESULTS]: post(RESULTS_ID, "finding", body, "Quick look 4 results") });
    expect(has(check(quickResults("# Quick look 4 results\n\nIt cost $40.\n")), 'practice 12: no "Call settled: <the ship-or-kill call, or none>" line')).toBe(true);
    expect(check(quickResults(PASSING_RESULTS))).toEqual([]);
  });

  test("the old cost and call line no longer counts", () => {
    const problems = check({ [RESULTS]: post(RESULTS_ID, "finding", "Cost and call: paid $412.50, meter $96; settled: KEEP\n") });
    expect(has(problems, 'practice 12: no "Call settled:')).toBe(true);
  });

  test("a results page without the line fails", () => {
    const problems = check({ [RESULTS]: post(RESULTS_ID, "finding", "# The hook raised loads\n\nIt cost $412.50.\n") });
    expect(has(problems, 'practice 12: no "Call settled: <the ship-or-kill call, or none>" line')).toBe(true);
  });
});

describe("old posts stay closed", () => {
  const failing = { ...prereg("# Plan\n"), [RESULTS]: post(RESULTS_ID, "finding", "# No line\n") };

  test("a failing prereg and results page already at the base are exempt", () => {
    const base = new Map(Object.entries(failing).map(([path, text]) => [path, Buffer.from(text)]));
    expect(check(failing, base)).toEqual([]);
  });

  test("the same posts, new in this change, fail", () => {
    expect(check(failing).filter((p) => p.includes("practice"))).toHaveLength(5);
  });

  test("with no base to compare against, the practices are not checked", () => {
    expect(check(failing, null)).toEqual([]);
  });

  test("every post on the committed wiki is exempt, though many older ones lack the format", () => {
    expect(checkWiki(repoRoot, { baseFiles: gitBaseFiles(repoRoot, "HEAD") }).problems.filter((p) => p.message.startsWith("practice"))).toEqual([]);
    expect(checkWiki(repoRoot, { baseFiles: new Map() }).problems.filter((p) => p.message.startsWith("practice")).length).toBeGreaterThan(0);
  });
});

describe("which plan rules block", () => {
  const ID = "2026-12-20-geva-9-hook-prereg";
  const LOOK = "2026-12-20-geva-9-hook-quick-look";
  const CALL = "2026-12-20-geva-9-hook-results";
  const PLAN = PASSING_PREREG.replace("Labelled outputs: 40", "Labelled outputs: 100");
  const PANEL_PLAN = PLAN.replace("Labels by: people", "Labels by: panel\nPanel: gemini-4-neon, gemini-4-carbon, claude-opus-5-5, grok-4.7\nPanel vote: family-weighted majority");
  const severities = (id: string, body: string, title?: string) => {
    const root = mkdtempSync(join(tmpdir(), "wiki-split-"));
    roots.push(root);
    const path = (id === CALL ? "wiki/board/" : "wiki/plans/") + id + ".md";
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, "wiki/README.md"), "# rules\n");
    writeFileSync(join(root, path), post(id, id === CALL ? "finding" : "plan", body, title));
    return [...new Set(checkWiki(root, { baseFiles: new Map(), markers: [] }).problems.map((p) => p.severity))];
  };
  const swap = (body: string, from: string | RegExp, to: string) => {
    const out = body.replace(from, to);
    expect(out).not.toBe(body);
    return out;
  };
  const without = (name: string) => swap(PLAN, new RegExp("## " + name + "\\n[\\s\\S]*?(?=\\n## |$)"), "");

  test("complete plans have no problem", () => {
    expect([severities(ID, PLAN), severities(ID, PANEL_PLAN), severities(LOOK, PASSING_QUICK), severities(CALL, PASSING_RESULTS)]).toEqual([[], [], [], []]);
  });

  test.each<[string, string, string]>([
    ["no Pilots section", ID, without("Pilots")],
    ["no pilot rows", ID, swap(PLAN, /^\| (?:hook on|no gstack).*\n/gm, "")],
    ["no budget", ID, swap(PLAN, "| $400 |", "| some |")],
    ["no pilot cap", ID, swap(PLAN, "| $40 |", "| |")],
    ["a pilot cap over a tenth", ID, swap(PLAN, "| $40 |", "| $41 |")],
    ["a row too malformed to read", ID, swap(PLAN, "| hook on | $400 |", "| hook on $400 |")],
    ["a short row with a pilot cap over a tenth", ID, swap(PLAN, /^\| hook on.*$/m, "| hook on | $400 | $90 |")],
    ["no Interim look section", ID, without("Interim look")],
    ["no planned paid spend", ID, swap(PLAN, "Planned paid spend: $700\n", "")],
    ["a judge from the lab it scores", ID, swap(PLAN, "openai/gpt-6-astra scores", "anthropic/claude-opus-5-6 scores")],
    ["a judge under the wrong lab", ID, swap(PLAN, "openai/gpt-6-astra scores", "acme/claude-opus-5-5 scores")],
    ["an unreadable judge line", ID, swap(PLAN, /^Judge: .*$/m, "Judge: Astra")],
    ["an unreadable scored model", ID, swap(PLAN, "scores anthropic/claude-opus-5-5", "scores Opus")],
    ["no Judge line", ID, swap(PLAN, /^Judge: .*\n/m, "")],
    ["no Judge check section", ID, without("Judge check")],
    ["a second Judge check section in a panel plan", ID, PANEL_PLAN + "\n## Judge check\n\nJudge: anthropic/claude-opus-5-6 scores anthropic/claude-opus-5-5\nLabelled outputs: 1\nKappa at least: 0.1\n"],
    ["too few labelled outputs", ID, swap(PLAN, "Labelled outputs: 100", "Labelled outputs: 99")],
    ["too low a kappa", ID, swap(PLAN, "Kappa at least: 0.6", "Kappa at least: 0.5")],
    ["a labeller from the judge's lab", ID, swap(swap(PLAN, "openai/gpt-6-astra scores", "google/gemini-4-carbon scores"), "Labels by: people", "Labels by: gemini-4-neon\nLabel kind: code")],
    ["a labeller from the judge's lab that is not an allowed one", ID, swap(PLAN, "Labels by: people", "Labels by: gpt-6.3-astra\nLabel kind: code")],
    ["a labeller written with the judge's lab", ID, swap(PLAN, "Labels by: people", "Labels by: openai/gpt-6.2-sol\nLabel kind: code")],
    ["a quick look with no section", LOOK, "# Quick look\n"],
    ["a quick look with no paid cap", LOOK, swap(PASSING_QUICK, "Paid cap: $60\n", "")],
    ["a quick look above $100", LOOK, swap(PASSING_QUICK, "Paid cap: $60", "Paid cap: $101")],
  ])("%s blocks", (_, id, body) => {
    expect(severities(id, body)).toContain("block");
  });

  test.each<[string, string, string]>([
    ["no Decision section", ID, without("Decision")],
    ["one outcome", ID, swap(PLAN, "- If the interval includes 0: it ships off by default.\n", "")],
    ["no part ran", ID, swap(PLAN, "the hook log shows the line in every pilot session", "")],
    ["no supply", ID, swap(PLAN, "6 tasks build and grade, 6 at once", "")],
    ["no judge cell", ID, swap(PLAN, "10 pilot outputs hand-labelled; the judge agrees on this arm", "")],
    ["a short row whose dollars still read", ID, swap(PLAN, /^\| hook on.*$/m, "| hook on | $400 | $40 |")],
    ["pooled errors", ID, swap(PLAN, "Errors read: per arm", "Errors read: pooled")],
    ["no labeller", ID, swap(PLAN, "Labels by: people\n", "")],
    ["a model labeller with no label kind", ID, swap(PLAN, "Labels by: people", "Labels by: gemini-4-neon")],
    ["a labeller from a scored model's lab only", ID, swap(swap(PLAN, "scores anthropic/claude-opus-5-5", "scores google/gemini-4-carbon"), "Labels by: people", "Labels by: gemini-4-neon\nLabel kind: code")],
    ["a labeller that is not an allowed one", ID, swap(PLAN, "Labels by: people", "Labels by: claude-opus-5-5\nLabel kind: code")],
    ["a panel with the wrong members", ID, swap(PANEL_PLAN, ", grok-4.7", "")],
    ["a panel with no vote", ID, swap(PANEL_PLAN, "Panel vote: family-weighted majority\n", "")],
    ["no half-way look", ID, swap(PLAN, /^At: .*\n/m, "")],
    ["no stop bounds", ID, swap(PLAN, /^Stop bounds: .*\n/m, "")],
    ["other looks", ID, swap(PLAN, "Other looks: none", "Other looks: weekly")],
    ["a quick look with no question", LOOK, swap(PASSING_QUICK, /^Question: .*\n/m, "")],
    ["a quick look with no stop rule", LOOK, swap(PASSING_QUICK, /^Stop rule: .*\n/m, "")],
    ["a quick look longer than a day", LOOK, swap(PASSING_QUICK, "Days: 1", "Days: 3")],
    ["no Call settled line", CALL, swap(PASSING_RESULTS, /^Call settled: .*\n/m, "")],
  ])("%s only warns", (_, id, body) => {
    expect(severities(id, body)).toEqual(["warn"]);
  });
});

describe("tighter parsing", () => {
  const spend = (v: string) => swap("Planned paid spend: $700", "Planned paid spend: " + v);

  test("a spaced multiplier fails closed, a glued one still reads", () => {
    expect(has(check(prereg(spend("$1.2 k"))), 'practice 6: "## Interim look" needs "Planned paid spend: $<n>"')).toBe(true);
    expect(has(check(prereg(spend("$1.2 M"))), 'practice 6: "## Interim look" needs "Planned paid spend: $<n>"')).toBe(true);
    expect(check(prereg(spend("$1.2k")))).toEqual([]);
    const quick = check({ [QUICK]: post(QUICK_ID, "plan", PASSING_QUICK.replace("Paid cap: $60", "Paid cap: $1.2 k")) });
    expect(has(quick, 'quick look: "Paid cap: $<n>" is missing')).toBe(true);
  });

  test("a value with more than one dollar figure fails closed", () => {
    expect(has(check(prereg(spend("$300 per arm, $1,200 in all"))), 'practice 6: "## Interim look" needs "Planned paid spend: $<n>"')).toBe(true);
    expect(has(check(prereg(swap("| $300 | $30 |", "| $300 | $20 to $30 |"))), 'arm "no gstack" needs its budget and pilot cap in dollars')).toBe(true);
    expect(has(check(prereg(swap("| $300 | $30 |", "| $300 | $40-80 |"))), 'arm "no gstack" needs its budget and pilot cap in dollars')).toBe(true);
    expect(has(check(prereg(spend("$300 per arm, 1,200 in all"))), 'practice 6: "## Interim look" needs "Planned paid spend: $<n>"')).toBe(true);
    expect(check(prereg(spend("$1,200 for the largest counted run")))).toEqual([]);
  });

  test("the judge's lab is read before the model name, past a router prefix", () => {
    const same = check(prereg(swap("Judge: openai/gpt-6-astra scores", "Judge: openrouter/anthropic/claude-opus-5-5 scores")));
    expect(has(same, 'practice 5: judge "openrouter/anthropic/claude-opus-5-5" is from the same model family as "anthropic/claude-opus-5-5"')).toBe(true);
    expect(check(prereg(swap("Judge: openai/gpt-6-astra scores", "Judge: openrouter/openai/gpt-6-astra scores")))).toEqual([]);
  });

  test("the judge's lab is the first segment, whatever follows the model name", () => {
    const suffix = check(prereg(swap("Judge: openai/gpt-6-astra scores", "Judge: anthropic/claude-fable-5-2/high scores")));
    expect(has(suffix, 'practice 5: judge "anthropic/claude-fable-5-2/high" is from the same model family as "anthropic/claude-opus-5-5"')).toBe(true);
    const slash = check(prereg(swap("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", "Judge: anthropic/claude-fable-5-2/ scores anthropic/claude-opus-5-5/")));
    expect(has(slash, 'practice 5: judge "anthropic/claude-fable-5-2/" is from the same model family as "anthropic/claude-opus-5-5/"')).toBe(true);
  });

  test("numbered prereg and results ids are checked", () => {
    expect(check(prereg("# Plan\n", "2026-11-20-geva-9-hook-prereg-v2", "A plan")).filter((p) => p.includes("practice"))).toHaveLength(4);
    expect(check(prereg("# Plan\n", "2026-11-20-geva-9-hook-prereg-2", "A plan")).filter((p) => p.includes("practice"))).toHaveLength(4);
    const id = "2026-11-20-geva-9-hook-results-v2";
    expect(has(check({ ["wiki/board/" + id + ".md"]: post(id, "finding", "# No line\n") }), "practice 12")).toBe(true);
    expect(check({ ["wiki/board/" + id + ".md"]: post(id, "finding", PASSING_RESULTS) })).toEqual([]);
  });

  test("sections inside an HTML comment are not read", () => {
    const hidden = PASSING_PREREG.replace(/## Decision\n\n- If[^\n]*\n- If[^\n]*\n/, (m) => "<!--\n" + m + "-->\n");
    expect(has(check(prereg(hidden)), 'practice 1: no "## Decision" section')).toBe(true);
    expect(check(prereg(PASSING_PREREG + "\n<!-- a reviewer's note -->\n"))).toEqual([]);
    expect(has(check(prereg(swap("## Judge check", "<!-- unclosed\n## Judge check"))), 'practice 5: no "## Judge check" section')).toBe(true);
  });

  test("a comment that closes and reopens on one line stays hidden, and text after a close is read", () => {
    const reopened = swap(/## Judge check\n[\s\S]*?Errors read: per arm\n/, "<!--\nnote\n--> <!--\n## Judge check\n\nJudge: none\n-->\n");
    expect(has(check(prereg(reopened)), 'practice 5: no "## Judge check" section')).toBe(true);
    const after = check(prereg(swap("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", "<!--\n-->Judge: none")));
    expect(after.filter((p) => p.includes('no "Judge:" line') || p.includes('no "## Judge check"'))).toEqual([]);
    expect(has(check(prereg(swap("Judge: openai/gpt-6-astra scores anthropic/claude-opus-5-5", "<!--\n-->"))), 'practice 5: "## Judge check" has no "Judge:" line')).toBe(true);
  });

  test("a backtick inside a closed comment does not hide the text after it", () => {
    const body = "# The hook raised loads\n\n<!-- A literal backtick: ` --> and `inline code`\n\n" + PASSING_RESULTS.replace(/^# [^\n]*\n\n/, "");
    expect(check({ [RESULTS]: post(RESULTS_ID, "finding", body) })).toEqual([]);
    expect(check(prereg("Write `` <!-- `` to hide a note.\n\n" + PASSING_PREREG))).toEqual([]);
  });

  test("a fenced <!-- does not hide the real sections after it", () => {
    expect(check(prereg("```\n<!-- a template note\n```\n\n" + PASSING_PREREG))).toEqual([]);
  });

  test("an inline-code <!-- does not open a comment that swallows a fence opener", () => {
    const template = PASSING_PREREG.replace(/^# [^\n]*\n\n/, "");
    for (const fenced of ["-->\n" + template, template + "-->\n"]) {
      const problems = check(prereg("# Plan\n\nWrite `<!--` to hide a note.\n\n```markdown\n" + fenced + "```\n"));
      for (const missing of ['practice 1: no "## Decision" section', 'practice 3: no "## Pilots" section', 'practice 5: no "## Judge check" section', 'practice 6: no "## Interim look" section']) {
        expect(has(problems, missing)).toBe(true);
      }
    }
  });

  test("a file with Windows line endings gets the line-ending problem, not missing sections", () => {
    const problems = check({ [PREREG]: post(PREREG_ID, "plan", PASSING_PREREG, "Preregistration: does the hook help?").replaceAll("\n", "\r\n") });
    expect(has(problems, "use LF line endings")).toBe(true);
    expect(problems.filter((p) => p.includes("practice"))).toEqual([]);
  });
});
