// Turns a benchmark's own grading files into the two numbers the plan uses: solved, and good enough to merge.
import { TASTEFUL } from "./pins.ts";

export interface Grade {
  /** null: the grading itself failed, so the attempt has no result. */
  solved: boolean | null;
  mergeable: boolean | null;
  /** Written tests alone, without the model that writes tests for feature tasks. */
  tests: { passed: number; total: number } | null;
  validation: { passed: number; total: number } | null;
  rubric: number | null;
  bloat: number | null;
  practice: number | null;
  taste: number | null;
  /** The gates that kept a solved change from counting as good enough to merge. */
  failed: string[];
}

export function seniorGrade(details: any, verifier: any, needsValidation: boolean): Grade {
  const tests = verifier && verifier.total > 0 ? { passed: verifier.passed, total: verifier.total } : null;
  const v = details?.validation, validation = v && v.total_stories > 0 ? { passed: v.passed_stories, total: v.total_stories } : null;
  const reward = details?.reward ?? null;
  const solved = reward === null || (needsValidation && !validation) ? null : reward === 1;
  const g: Grade = {
    solved, mergeable: null, tests, validation,
    rubric: details?.rubric?.score ?? null,
    bloat: details?.taste?.patch_bloat?.bloat_ratio ?? null,
    practice: details?.taste?.taste?.practice_alignment_score ?? null,
    taste: details?.taste?.taste?.relative_taste_score ?? null,
    failed: [],
  };
  // The written tests come first and all have to pass, so one failure settles it without the paid graders.
  if (tests && tests.passed < tests.total) return { ...g, solved: false, mergeable: false };
  if (solved === null) return g;
  if (!solved) return { ...g, mergeable: false };
  // Some tasks ship an empty rubric. Snorkel publishes no rubric score for them and leaves that gate out.
  const noRubric = details?.rubric?.status === "skipped:no_criteria";
  const missing = [...(noRubric ? [] : [["rubric", g.rubric]]), ["bloat", g.bloat], ["practice", g.practice], ["taste", g.taste]].filter(([, x]) => x === null).map(([n]) => n as string);
  if (missing.length) return { ...g, failed: missing.map((n) => `${n}: no score`) };
  if (!noRubric && g.rubric! <= TASTEFUL.rubricAbove) g.failed.push("rubric");
  if (g.bloat! >= TASTEFUL.bloatBelow) g.failed.push("bloat");
  if (g.practice! <= TASTEFUL.practiceAbove) g.failed.push("practice");
  if (g.taste! <= TASTEFUL.tasteAbove) g.failed.push("taste");
  return { ...g, mergeable: g.failed.length === 0 };
}

/** MergeReady-Bench's rule: every code check passes, and its code-review judge gives 1. */
export function mergeReady(checks: Record<string, number> | null, codeReview: number | null): { solved: boolean | null; checks_ok: boolean | null; mergeable: boolean | null; failed: string[] } {
  if (!checks || checks["fixes-the-bug"] === undefined || checks["no-regressions"] === undefined) return { solved: null, checks_ok: null, mergeable: null, failed: [] };
  const failed = Object.entries(checks).filter(([k, v]) => k !== "reward" && v !== 1).map(([k]) => k);
  const solved = checks["fixes-the-bug"] === 1 && checks["no-regressions"] === 1, ok = failed.length === 0;
  return { solved, checks_ok: ok, mergeable: !ok ? false : codeReview === null ? null : codeReview === 1, failed };
}
