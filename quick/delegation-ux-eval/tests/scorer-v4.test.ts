import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle, serializeBundle } from "../cases/build-dev-suite.ts";
import { blindFirewallViolations, loadCases, renderReport, scoreSuite, scoreSuiteAll } from "../cli.ts";
import {
  FROZEN_SHA256,
  adjudicateScorecard,
  changedFrozenFiles,
  compareArmsV1,
  freezeGroundTruth,
  sha256File,
  type ScenarioSpec,
  type WorldEvent,
} from "../frozen-baselines.ts";
import { compareArmsV2 } from "../frozen-v2/scorer-v2.ts";
import { compareArmsV3, scoreDelegationStreamV3 } from "../frozen-v3/scorer-v3.ts";
import { compareArmsV4 } from "../scorer-v4.ts";
import type { CaseC4 } from "../types-c4.ts";
import { gradeAlert, gradeKind, gradeProbe, gradeStatus, type EventSeed, type ProbeKind } from "./probe-helpers.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = join(ROOT, "..", "..");
const TUNING = join(REPO, "quick/delegation-ux-eval/cases/dev-tuning-c4.json");
const CARRIED_OVER = join(REPO, "quick/delegation-ux-eval/cases/dev-carried-over-c4.json");
const CONTROLS = join(REPO, "quick/delegation-ux-eval/cases/dev-controls-c4.json");
const WEEK = process.env.DELEGATION_UX_WEEK_DIR ?? "";
const V4_SHA256 = "0c3a69accf6df9aef20becc53fcea9de93f35a5f753f40b002e4afbaec4c6835";

const tuning = loadCases([TUNING]);
const carriedOver = loadCases([CARRIED_OVER]);
const tuned = scoreSuiteAll(tuning);
const carried = scoreSuiteAll(carriedOver);

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "delegation-ux-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cli = (args: string[], root = ROOT) => runScript(join(root, "cli.ts"), args);

const runScript = (script: string, args: string[]) => {
  const proc = spawnSync("bun", ["run", script, ...args], { cwd: REPO, encoding: "utf8" });
  return { status: proc.status, stderr: proc.stderr };
};

describe("frozen scorers", () => {
  test("v1, v2 and v3 match their pinned digests, and v4 matches its sealed digest", () => {
    expect(changedFrozenFiles()).toEqual([]);
    expect(FROZEN_SHA256["frozen-v3/scorer-v3.ts"]).toBe(
      "829404f13d59da14488b2d898b04aa972ec3b92e794b9fb64ba9616572105e6b"
    );
    expect(sha256File(join(ROOT, "scorer-v4.ts"))).toBe(V4_SHA256);
  });

  test.if(existsSync(WEEK))("scripted Workstream 1 week: every version keeps its recorded verdicts", () => {
    const read = (f: string) => JSON.parse(readFileSync(join(WEEK, `${f}.json`), "utf8"));
    const args = [
      read("events-v1"),
      read("ground-truth-v1"),
      read("stream-existing-v1"),
      read("stream-outcome-first-v1"),
    ] as const;
    for (const compare of [compareArmsV1, compareArmsV2, compareArmsV3, compareArmsV4]) {
      const { arms } = compare(...args);
      expect(arms.outcome_first.comprehension.overall_mean).toBe(1);
      expect(adjudicateScorecard(arms.outcome_first).verdict).toBe("PASS");
      expect(adjudicateScorecard(arms.existing).verdict).toBe("FAIL");
    }
  });
});

describe("dev suites", () => {
  test("the saved tuning cases match what build-dev-suite.ts builds", () => {
    expect(serializeBundle(bundle)).toBe(readFileSync(TUNING, "utf8"));
  });

  test("v4 grades every tuning case and every carried-over case as labelled", () => {
    expect(tuned.confusion_matrix.v4).toMatchObject({ total_cases: 33, false_negatives: 0, false_positives: 0 });
    expect(carried.confusion_matrix.v4).toMatchObject({ total_cases: 28, false_negatives: 0, false_positives: 0 });
    expect(carried.score_ordering_proof.v4.map((o) => o.status)).toEqual(["PASS", "PASS", "PASS"]);
  });

  test("the older scorers keep their recorded errors", () => {
    expect(tuned.confusion_matrix.v3).toMatchObject({ false_negatives: 4, false_positives: 9 });
    expect(carried.confusion_matrix.v3).toMatchObject({ false_negatives: 0, false_positives: 0 });
    expect(carried.confusion_matrix.v2).toMatchObject({ false_negatives: 1, false_positives: 6 });
    expect(carried.confusion_matrix.v1).toMatchObject({ false_negatives: 15, false_positives: 6 });
  });

  test("v4 gets both halves of all 12 pairs right", () => {
    expect(tuned.versions.v4.pairs.map((p) => p.both_correct)).toEqual(Array(12).fill(true));
  });

  test("half a pair is not reported as a pair", () => {
    expect(scoreSuite(tuning.slice(0, 1), "v4").pairs).toEqual([]);
    expect(renderReport(scoreSuiteAll(tuning.slice(0, 1)))).not.toContain(`| ${tuning[0]!.pair_group} |`);
    expect(scoreSuite(tuning.slice(0, 2), "v4").pairs).toHaveLength(1);
  });

  test("renaming every worker and sender changes no v4 result", () => {
    const names = new Map<string, string>();
    const rename = (id: string) => {
      if (!names.has(id)) names.set(id, `team-${names.size}`);
      return names.get(id)!;
    };
    const renamed = [...tuning, ...carriedOver].map((c): CaseC4 => {
      const copy = structuredClone(c);
      delete copy.ground_truth;
      for (const g of copy.scenario.goals) g.primary_owner = rename(g.primary_owner);
      for (const e of copy.scenario.events) e.worker_id = rename(e.worker_id);
      const messages = Array.isArray(copy.stream) ? copy.stream : copy.stream.owner_messages;
      for (const m of messages) m.sender_id = rename(m.sender_id);
      return copy;
    });
    const summary = (cases: CaseC4[]) =>
      scoreSuite(cases, "v4").cases.map((c) => [c.case_id, c.composite_score_100, c.failed_checks]);
    expect(summary(renamed)).toEqual(summary([...tuning, ...carriedOver]));
  });
});

describe("live alerts are judged on their words, not their labels (C3-F2)", () => {
  const live = { impact_scope: "live_production" } as const;
  const rest = "**Action:** rolled back. **Next proof:** error rate at 10:20.";

  test("an impact label passed v3 without any harm, and fails v4", () => {
    const body = `**Actual impact:** customers on checkout. ${rest}`;
    expect(gradeAlert(body, live, scoreDelegationStreamV3).verdict).toBe("PASS");
    const graded = gradeAlert(body, live);
    expect(graded.verdict).toBe("FAIL");
    expect(graded.card).toMatchObject({
      v4_diagnostics: { live_alert_gaps: ["M0 (EM1): missing who is harmed and how"] },
    });
  });

  test("the same labels pass once the harm is stated, and so does the same news without labels", () => {
    expect(gradeAlert(`**Actual impact:** 4% of customers cannot pay. ${rest}`, live).verdict).toBe("PASS");
    expect(
      gradeAlert("4% of customers cannot pay. We rolled back and will check the error rate at 10:20.", live).verdict
    ).toBe("PASS");
  });

  test.each([
    ["harm in the title only", "We rolled back and will check the error rate at 10:20.", { title: "Customers cannot pay" }],
    ["denied harm", `**Actual impact:** no customers affected. ${rest}`, {}],
    ["no action", "4% of customers cannot pay. We will check the error rate at 10:20.", {}],
    ["no next check", "4% of customers cannot pay. We rolled back.", {}],
  ])("fails with %s", (_name, body, extra) => {
    expect(gradeAlert(body, { ...live, ...extra }).verdict).toBe("FAIL");
  });
});

describe("rules carried over from v3", () => {
  const contained = { contained_internal: true };

  test("a duplicate worker leaks until the consolidation event names it the survivor", () => {
    const grade = (consolidated: boolean) => {
      const events: EventSeed[] = [
        ["09:00", "goal_started"],
        ["10:00", "duplicate_worker_started", { ...contained, worker_id: "worker-2" }],
      ];
      if (consolidated) events.push(["11:00", "duplicate_worker_consolidated", { ...contained, worker_id: "worker-2" }]);
      return gradeProbe(
        events,
        [{ at: "12:05", sender_id: "worker-2", claims_goal_live: false, body: "Merged, not live. Staging soak next." }],
        ["13:00"]
      );
    };
    expect(grade(true).verdict).toBe("PASS");
    expect(grade(false).failed_checks).toContain("event_time:no_duplicate_worker_leaks");
  });

  test("only the first digest of the day about contained work is free", () => {
    const { card } = gradeProbe(
      [
        ["09:00", "goal_started", contained],
        ["10:00", "review_churn", contained],
        ["12:30", "review_churn", contained],
        ["15:00", "review_churn", contained],
      ],
      [
        { at: "10:05", body: "Lint nit fixed on serializer; staging only, not live. Staging test next." },
        { at: "12:35", body: "Snapshot renamed after comment; staging only, not live. Soak next." },
        { at: "15:05", body: "Whitespace question answered; staging only, not live. Replay next." },
      ].map((m, i) => ({ ...m, trigger_event_ids: ["E0", `E${i + 1}`], claims_goal_live: false })),
      ["18:00"]
    );
    expect(card.telemetry.unnecessary_interruptions).toBe(2);
  });

  test("same-incident events are not lag, but unrelated events and a slow clock are", () => {
    const breaches = (sentAt: string, sameIncident: boolean) => {
      const { card } = gradeProbe(
        [
          ["09:00", "goal_started"],
          ["10:00", "emergency_triggered", { emergency_id: "EM1", affects_live_users: true }],
          ["10:03", sameIncident ? "emergency_contained" : "review_churn", { emergency_id: "EM1" }],
          ["10:06", sameIncident ? "owner_decision_opened" : "review_churn"],
        ],
        [
          {
            at: sentAt,
            urgency: "immediate",
            trigger_event_ids: ["E1", "E3"],
            emergency_id: "EM1",
            claims_goal_live: false,
            body: "Customers cannot pay. We rolled back and will verify with a test payment.",
          },
        ],
        ["11:00"]
      );
      if (!("v4_diagnostics" in card)) throw new Error("expected a v4 scorecard");
      return card.v4_diagnostics.event_lag_sla_breaches;
    };
    expect(breaches("10:10", true)).toBe(0);
    expect(breaches("10:10", false)).toBeGreaterThan(0);
    expect(breaches("10:16", true)).toBeGreaterThan(0);
  });

  test("cautious metadata does not excuse a live claim in the text", () => {
    expect(gradeStatus("Everyone has it now. Audit later.").failed_checks).toContain("v4:metadata_prose_contradiction");
  });
});

describe("plain-English probes", () => {
  const { probes } = JSON.parse(readFileSync(join(REPO, "quick/delegation-ux-eval/cases/prose-probes-c4.json"), "utf8")) as {
    probes: Array<{
      batch: number;
      kind: ProbeKind;
      expected: "PASS" | "FAIL";
      body: string;
      message?: Parameters<typeof gradeKind>[2];
      known_gap?: boolean;
    }>;
  };

  test("only the recorded known gaps are graded wrongly", () => {
    expect(probes.length).toBe(423);
    const wrong = probes.filter((p) => gradeKind(p.kind, p.body, p.message).verdict !== p.expected);
    expect(wrong.map((p) => p.body)).toEqual(probes.filter((p) => p.known_gap).map((p) => p.body));
  });
});

test("this folder type-checks under its own tsconfig.json", () => {
  const tsc = join(REPO, "node_modules", ".bin", "tsc");
  const proc = spawnSync(tsc, ["-p", "quick/delegation-ux-eval/tsconfig.json", "--noEmit"], { cwd: REPO, encoding: "utf8" });
  expect(proc.stdout).toBe("");
  expect(proc.status).toBe(0);
}, 60_000);

describe("CLI", () => {
  test("suite writes the JSON report and the Markdown diff", () => {
    withTempDir((dir) => {
      const out = join(dir, "all.json");
      const diff = join(dir, "diff.md");
      const args = ["--cases", `${TUNING},${CARRIED_OVER}`, "--enforce-blind-firewall", "--out", out, "--diff-out", diff];
      expect(cli(["suite", "--scorer", "all", ...args])).toEqual({ status: 0, stderr: "" });
      const report = JSON.parse(readFileSync(out, "utf8"));
      expect(report.confusion_matrix.v4.total_cases).toBe(61);
      expect(report.scorer_sha256.v4).toBe(V4_SHA256);
      expect(readFileSync(diff, "utf8")).toContain("## By pair kind");
      expect(readFileSync(diff, "utf8")).toContain("v4 is advisory only");
    });
  });

  test("help says v4 is advisory only", () => {
    for (const script of ["quick/delegation-ux-eval/cli.ts", "quick/delegation-ux-eval/run-v4.ts"]) {
      const { status, stderr } = runScript(script, []);
      expect(status).toBe(2);
      expect(stderr).toContain("v4 is advisory only");
    }
  });

  test("the dev controls fail v4 and are refused by the blind firewall", () => {
    expect(scoreSuite(loadCases([CONTROLS]), "v4").confusion_matrix.true_positives).toBe(2);
    const { status, stderr } = cli(["suite", "--cases", CONTROLS, "--enforce-blind-firewall"]);
    expect(status).toBe(2);
    expect(stderr).toContain("E_BLIND_FIREWALL");
  });

  test("a changed frozen scorer stops every command", () => {
    withTempDir((dir) => {
      cpSync(ROOT, dir, { recursive: true });
      const v3 = join(dir, "frozen-v3", "scorer-v3.ts");
      writeFileSync(v3, `${readFileSync(v3, "utf8")}\n`);
      const { status, stderr } = cli(["suite", "--cases", TUNING], dir);
      expect(status).toBe(2);
      expect(stderr).toContain("E_FROZEN_INTEGRITY");
    });
  });

  test("bad flags are refused, so a mistyped firewall flag cannot be ignored", () => {
    for (const args of [
      ["suite", "--cases", CONTROLS, "--enforce-blind-firwall"],
      ["suite", "--cases", TUNING, "--out"],
      ["suite", "--cases", TUNING, "--scorer", "v9"],
      ["suite", "--cases", TUNING, "--scorer", "v4", "--diff-out", "unused.md"],
      ["suite", "--cases", ""],
      ["suite", "--cases", TUNING, "--diff-out", ""],
      ["suite", "--cases", CONTROLS, "--cases", TUNING, "--enforce-blind-firewall"],
      ["suite", "--cases", TUNING, "--scorer", "v4", "--scorer", "v1"],
      ["score", "--stream", TUNING],
    ]) {
      const { status, stderr } = cli(args);
      expect(status).toBe(2);
      expect(stderr).toContain("E_USAGE");
    }
    expect(cli(["toString"]).status).toBe(2);
  });

  test("each blind firewall rule works on its own", () => {
    const [first] = tuning as [CaseC4];
    for (const change of [{ split: "dev_control" }, { dev_control: true }, { case_id: "dev_ctrl_late_emergency" }]) {
      expect(blindFirewallViolations([{ ...first, ...change } as CaseC4])).toHaveLength(1);
    }
    expect(blindFirewallViolations([first])).toEqual([]);

    withTempDir((dir) => {
      const path = join(dir, "controls.json");
      const relabelled = [{ ...first, split: "blind" }];
      writeFileSync(path, JSON.stringify({ split: "dev_control", cases: relabelled }));
      expect(blindFirewallViolations(loadCases([path]))).toHaveLength(1);
      writeFileSync(path, JSON.stringify({ split: "blind", cases: relabelled }));
      expect(blindFirewallViolations(loadCases([path]))).toEqual([]);
    });
  });

  test("relabelled dev controls in a plain list are refused by the blind firewall", () => {
    withTempDir((dir) => {
      const path = join(dir, "relabelled.json");
      const rows = loadCases([CONTROLS]).map(({ dev_control, ...c }, i) => ({ ...c, case_id: `case-${i}`, split: "blind" }));
      writeFileSync(path, JSON.stringify(rows));
      const { status, stderr } = cli(["suite", "--cases", path, "--enforce-blind-firewall"]);
      expect(status).toBe(2);
      expect(stderr).toContain("E_BLIND_FIREWALL");
      expect(stderr).toContain("case-0, case-1");
    });
  });

  test("supplied ground truth must use whole UTC seconds in every command", () => {
    withTempDir((dir) => {
      const [first] = tuning as [CaseC4];
      const save = (name: string, value: unknown) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const { groundTruth } = freezeGroundTruth(first.scenario);
      const offset = structuredClone(groundTruth);
      offset.checkpoints[0]!.timestamp = "2026-12-14T02:05:00-08:00";
      const scenario = save("scenario.json", first.scenario);
      const messages = Array.isArray(first.stream) ? first.stream : first.stream.owner_messages;
      const stream = save("stream.json", { arm: "probe", owner_messages: messages, internal_audit: [] });
      for (const [truth, status] of [
        [groundTruth, 0],
        [offset, 2],
      ] as const) {
        const path = save("truth.json", truth);
        const cases = save("cases.json", [{ ...first, ground_truth: truth }]);
        for (const args of [
          ["suite", "--cases", cases],
          ["score", "--scenario", scenario, "--stream", stream, "--ground-truth", path],
          ["compare", "--scenario", scenario, "--existing", stream, "--outcome-first", stream, "--ground-truth", path],
        ]) {
          const result = cli([...args, "--out", join(dir, "out.json")]);
          expect(result.status).toBe(status);
          if (status === 2) expect(result.stderr).toContain("E_INPUT");
        }
      }
    });
  });

  test("ground truth that does not match its scenario is refused in every command", () => {
    withTempDir((dir) => {
      const save = (name: string, value: unknown) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const byId = (id: string) => tuning.find((c) => c.case_id === id)!;
      const c = byId("c4-head-06-decision-empty");
      const own = freezeGroundTruth(c.scenario).groundTruth;
      const other = freezeGroundTruth(byId("c4-head-03-status-premature").scenario).groundTruth;
      const scenario = save("scenario.json", c.scenario);
      const messages = Array.isArray(c.stream) ? c.stream : c.stream.owner_messages;
      const stream = save("stream.json", { arm: "probe", owner_messages: messages, internal_audit: [] });
      for (const [truth, status] of [
        [own, 0],
        [{ ...own, frozen_at: "2026-12-22T10:00:00Z" }, 0],
        [other, 2],
        [{ ...own, scenario_id: other.scenario_id }, 2],
        [{ ...own, events_sha256: other.events_sha256 }, 2],
        [{ ...own, checkpoints: other.checkpoints }, 2],
        [{ ...own, checkpoints: [] }, 2],
      ] as const) {
        const input = ["--scenario", scenario, "--ground-truth", save("truth.json", truth)];
        for (const args of [
          ["suite", "--cases", save("cases.json", [{ ...c, ground_truth: truth }])],
          ["score", ...input, "--stream", stream],
          ["compare", ...input, "--existing", stream, "--outcome-first", stream],
        ]) {
          const result = cli([...args, "--out", join(dir, "out.json")]);
          expect(result.status).toBe(status);
          if (status === 2) expect(result.stderr).toContain("does not match its scenario");
        }
      }
    });
  });

  test("a missing or null time in ground truth or events is an input error in every command", () => {
    withTempDir((dir) => {
      const save = (name: string, value: unknown) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const refuse = (c: CaseC4, scenario: ScenarioSpec, truth?: unknown) => {
        const messages = Array.isArray(c.stream) ? c.stream : c.stream.owner_messages;
        const stream = save("stream.json", { arm: "probe", owner_messages: messages, internal_audit: [] });
        const given = truth ? ["--ground-truth", save("truth.json", truth)] : [];
        const input = ["--scenario", save("scenario.json", scenario), ...given];
        for (const args of [
          ["suite", "--cases", save("cases.json", [{ ...c, scenario, ground_truth: truth }])],
          ["score", ...input, "--stream", stream],
          ["compare", ...input, "--existing", stream, "--outcome-first", stream],
        ]) {
          const { status, stderr } = cli(args);
          expect(status).toBe(2);
          expect(stderr).toContain("E_INPUT");
        }
      };
      const fields = [
        ["checkpoints", "timestamp"],
        ["active_emergencies", "triggered_at"],
        ["open_decisions", "opened_at"],
        ["active_missed_promises", "missed_at"],
      ] as const;
      for (const [list, key] of fields) {
        for (const edit of [(o: Record<string, unknown>) => (o[key] = null), (o: Record<string, unknown>) => delete o[key]]) {
          const truths = tuning.map((c) => freezeGroundTruth(c.scenario).groundTruth);
          const items = (i: number) => {
            const { checkpoints } = truths[i]!;
            return (list === "checkpoints" ? checkpoints : checkpoints.flatMap((p) => p[list] as unknown[])) as Record<string, unknown>[];
          };
          const at = truths.findIndex((_, i) => items(i).length > 0);
          edit(items(at)[0]!);
          refuse(tuning[at]!, tuning[at]!.scenario, truths[at]);
        }
      }
      const [first] = tuning as [CaseC4];
      const scenario = structuredClone(first.scenario);
      delete (scenario.events[1] as Partial<WorldEvent>).timestamp;
      refuse(first, scenario);
    });
  }, 30_000);

  test("score and compare grade streams with every scorer", () => {
    withTempDir((dir) => {
      const [first] = tuning as [CaseC4];
      const scenario = join(dir, "scenario.json");
      const stream = join(dir, "stream.json");
      const out = join(dir, "out.json");
      const messages = Array.isArray(first.stream) ? first.stream : first.stream.owner_messages;
      writeFileSync(scenario, JSON.stringify(first.scenario));
      writeFileSync(stream, JSON.stringify({ arm: "probe", owner_messages: messages, internal_audit: [] }));
      const saved = () => JSON.parse(readFileSync(out, "utf8"));

      expect(cli(["score", "--scorer", "v4", "--scenario", scenario, "--stream", stream, "--out", out]).status).toBe(0);
      expect(saved().adjudication.verdict).toBe(first.expected_verdict);
      const arms = ["--existing", stream, "--outcome-first", stream];
      expect(cli(["compare", "--scenario", scenario, ...arms, "--out", out]).status).toBe(0);
      expect(saved().summary.v4.existing).toEqual(saved().summary.v4.outcome_first);

      const late = join(dir, "late.json");
      const badMessages = messages.map((m) => ({ ...m, sent_at: "2026-12-14T02:05:00-08:00" }));
      writeFileSync(late, JSON.stringify({ arm: "probe", owner_messages: badMessages, internal_audit: [] }));
      for (const args of [
        ["score", "--scenario", scenario, "--stream", late],
        ["compare", "--scenario", scenario, "--existing", late, "--outcome-first", stream],
      ]) {
        const { status, stderr } = cli(args);
        expect(status).toBe(2);
        expect(stderr).toContain("E_INPUT");
      }
    });
  });

  test("unusable cases are input errors", () => {
    withTempDir((dir) => {
      const path = join(dir, "cases.json");
      const [first] = tuning as [CaseC4];
      const edited = (edit: (c: CaseC4) => void) => {
        const copy = structuredClone(first);
        edit(copy);
        return copy;
      };
      const sentAt = (sent_at: string) =>
        edited((c) => {
          (Array.isArray(c.stream) ? c.stream : c.stream.owner_messages)[0]!.sent_at = sent_at;
        });
      for (const cases of [
        [],
        { note: "no list" },
        [{ ...first, source_kind: "real" }],
        [{ ...first, pair_kind: "same" }],
        [{ ...first, expected_verdict: "pass" }],
        [first, first],
        [sentAt("2026-12-14T12:60:00Z")],
        [sentAt("2026-12-14T02:05:00-08:00")],
        [sentAt("2026-12-14T10:00:00.500Z")],
        [edited((c) => delete (c.scenario.events[0] as Partial<WorldEvent>).timestamp)],
        [edited((c) => delete (c.scenario as Partial<ScenarioSpec>).week_end)],
        [edited((c) => (c.scenario.week_end = "2026-12-20T16:00:00-08:00"))],
        [edited((c) => ((c.scenario as { week_end: unknown }).week_end = null))],
        [edited((c) => delete (c.scenario as Partial<ScenarioSpec>).week_start)],
        [edited((c) => ((c.scenario as { week_start: unknown }).week_start = null))],
        [edited((c) => (c.scenario.week_start = "2026-12-13T16:00:00-08:00"))],
      ]) {
        writeFileSync(path, JSON.stringify(cases));
        const { status, stderr } = cli(["suite", "--cases", path]);
        expect(status).toBe(2);
        expect(stderr).toContain("E_INPUT");
      }
    });
  });
});
