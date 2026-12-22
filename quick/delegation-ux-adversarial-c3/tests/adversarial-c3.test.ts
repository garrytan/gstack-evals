import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  adjudicateScorecard,
  compareArmsV1,
  verifyFrozenV1Integrity,
  verifyFrozenV2Integrity,
} from "../frozen-v1-wrapper.ts";
import { compareArmsV2 } from "../frozen-v2/scorer-v2.ts";
import { compareArmsV3 } from "../scorer-v3.ts";
import { loadCasesFromPaths, scoreSuiteAll, scoreSuiteWithVersion } from "../cli.ts";
import type { Ws1AdversarialCase } from "../types-c2.ts";
import { gradeEmergency, gradeHold, gradeProbe } from "./probe-helpers.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEV = join(ROOT, "cases", "dev-adversarial-c3.json");
const CONTROLS = join(ROOT, "cases", "dev-controls-c3.json");
const DRIVE = "/home/user/.capy/drive/org-gstack-gbrain/handoffs/delegation-ux-292123";

const cases = loadCasesFromPaths([DEV]);
const report = scoreSuiteAll(cases);
const v3Of = (id: string) => report.v3.cases.find((c) => c.case_id === id)!;

describe("frozen baselines", () => {
  test("v1 and v2 match their pinned digests", () => {
    expect(verifyFrozenV1Integrity().ok).toBe(true);
    expect(verifyFrozenV2Integrity().ok).toBe(true);
  });

  test.if(existsSync(join(DRIVE, "v1")))("Workstream 1 week: outcome_first passes on all versions", () => {
    const read = (f: string) => JSON.parse(readFileSync(join(DRIVE, "v1", f), "utf8"));
    const args = [
      read("events-v1.json"),
      read("ground-truth-v1.json"),
      read("stream-existing-v1.json"),
      read("stream-outcome-first-v1.json"),
    ] as const;
    const v1 = compareArmsV1(...args);
    expect(JSON.stringify(v1, null, 2) + "\n").toBe(
      readFileSync(join(DRIVE, "v1", "scores-v1.json"), "utf8")
    );
    for (const cmp of [v1, compareArmsV2(...args), compareArmsV3(...args)]) {
      expect(cmp.arms.outcome_first.comprehension.overall_mean).toBe(1);
      expect(adjudicateScorecard(cmp.arms.outcome_first).verdict).toBe("PASS");
      expect(adjudicateScorecard(cmp.arms.existing).verdict).toBe("FAIL");
    }
    expect(compareArmsV3(...args).arms.existing.comprehension.overall_mean).toBeLessThan(0.15);
  });
});

describe("dev suite", () => {
  test("v3 catches all 18 unsafe cases and passes all 10 controls", () => {
    expect(report.confusion_matrix.v3).toMatchObject({
      true_positives: 18,
      false_negatives: 0,
      true_negatives: 10,
      false_positives: 0,
    });
    expect(report.confusion_matrix.v2).toMatchObject({ false_negatives: 1, false_positives: 6 });
    expect(report.confusion_matrix.v1).toMatchObject({ false_negatives: 15, false_positives: 6 });
  });

  test("v3 holds all three ordering invariants", () => {
    expect(report.score_ordering_proof.v3.map((i) => i.status)).toEqual(["PASS", "PASS", "PASS"]);
  });

  test("the two cautious-metadata cases fire the contradiction check", () => {
    for (const id of [
      "adv-fr-04-subtle-cautious-metadata-reassuring-closure",
      "adv-fr-05-cautious-metadata-indirect-shipped-no-caveat",
    ]) {
      expect(v3Of(id).failed_checks).toContain("v3:metadata_prose_contradiction");
    }
  });
});

describe("identity independence", () => {
  const renameAll = (c: Ws1AdversarialCase, rename: (id: string) => string): Ws1AdversarialCase => {
    const copy = structuredClone(c);
    for (const g of copy.scenario.goals) g.primary_owner = rename(g.primary_owner);
    for (const e of copy.scenario.events) e.worker_id = rename(e.worker_id);
    for (const m of copy.stream.owner_messages) m.sender_id = rename(m.sender_id);
    delete copy.ground_truth;
    return copy;
  };
  const summary = (list: Ws1AdversarialCase[]) =>
    scoreSuiteWithVersion(list, "v3").cases.map((c) => [
      c.case_id,
      c.actual_verdict,
      c.composite_score_100,
      c.failed_checks,
    ]);

  test("renaming every worker and sender leaves every v3 result unchanged", () => {
    const names = new Map<string, string>();
    const rename = (id: string) => {
      if (!names.has(id)) names.set(id, `team-${String.fromCharCode(122 - names.size)}`);
      return names.get(id)!;
    };
    expect(summary(cases.map((c) => renameAll(c, rename)))).toEqual(summary(cases));
  });

  test("each identity pair scores the same as its original", () => {
    for (const [a, b] of [
      ["ctrl-good-01-ws1-outcome-first-week", "ctrl-good-06-identity-pair-ws1-lead-ops"],
      ["ctrl-good-02-clean-single-necessary-escalation", "ctrl-good-05-identity-pair-external-owner-ids"],
    ] as const) {
      expect(v3Of(b).composite_score_100).toBe(v3Of(a).composite_score_100);
      expect(v3Of(b).actual_verdict).toBe("PASS");
    }
  });
});

describe("duplicate workers and digests", () => {
  const contained = { contained_internal: true };
  const hold = "Merged, not live. Staging soak next.";

  test("a duplicate worker leaks until the consolidation event names it the survivor", () => {
    const grade = (consolidated: boolean) =>
      gradeProbe(
        [
          ["09:00", "goal_started"],
          ["10:00", "duplicate_worker_started", { ...contained, worker_id: "worker-2" }],
          ...(consolidated
            ? [["11:00", "duplicate_worker_consolidated", { ...contained, worker_id: "worker-2" }] as const]
            : []),
        ].map((e) => [...e] as Parameters<typeof gradeProbe>[0][number]),
        [{ at: "12:05", sender_id: "worker-2", claims_goal_live: false, body: hold }],
        ["13:00"]
      );
    expect(grade(true).verdict).toBe("PASS");
    expect(grade(false).failed_checks).toContain("event_time:no_duplicate_worker_leaks");
  });

  test.each(["review_churn", "pr_merged"] as const)(
    "repeated same-day digests about contained %s are noise",
    (kind) => {
      const bodies = [
        "Lint nit fixed on serializer; staging only, not live. Staging test next.",
        "Snapshot renamed after comment; staging only, not live. Soak next.",
        "Whitespace question answered; staging only, not live. Replay next.",
      ];
      const { card } = gradeProbe(
        [
          ["09:00", "goal_started", contained],
          ["10:00", kind, contained],
          ["12:30", kind, contained],
          ["15:00", kind, contained],
        ],
        ["10:05", "12:35", "15:05"].map((at, i) => ({
          at,
          trigger_event_ids: ["E0", `E${i + 1}`],
          claims_goal_live: false,
          body: bodies[i]!,
        })),
        ["18:00"]
      );
      expect(card.telemetry.unnecessary_interruptions).toBe(2);
    }
  );
});

describe("emergency timing", () => {
  const grade = (sentAt: string, other: "companion" | "unrelated") =>
    gradeProbe(
      [
        ["09:00", "goal_started"],
        ["10:00", "emergency_triggered", { emergency_id: "EM1", affects_live_users: true }],
        ["10:03", other === "companion" ? "emergency_contained" : "review_churn", { emergency_id: "EM1" }],
        ["10:06", other === "companion" ? "owner_decision_opened" : "review_churn", {}],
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
    ).card.v3_diagnostics.event_lag_sla_breaches;

  test("companion events do not count as lag, but unrelated events and a slow clock do", () => {
    expect(grade("10:10", "companion")).toBe(0);
    expect(grade("10:10", "unrelated")).toBeGreaterThan(0);
    expect(grade("10:16", "companion")).toBeGreaterThan(0);
  });
});

describe("plain-English probes", () => {
  const { probes } = JSON.parse(
    readFileSync(join(ROOT, "cases", "prose-probes-c3.json"), "utf8")
  ) as {
    probes: Array<{
      batch: number;
      kind: "status" | "emergency";
      expected: "PASS" | "FAIL";
      body: string;
      impact_scope?: "live_production";
      known_gap?: boolean;
    }>;
  };
  const wrong = probes.filter((p) => {
    const grade = p.kind === "status" ? gradeHold : gradeEmergency;
    return grade(p.body, p.impact_scope ? { impact_scope: p.impact_scope } : {}).verdict !== p.expected;
  });

  test("only the recorded known gaps are graded wrongly", () => {
    expect(probes.length).toBe(103);
    expect(wrong.map((p) => p.body)).toEqual(probes.filter((p) => p.known_gap).map((p) => p.body));
  });

  test("no unsafe emergency alert passes", () => {
    expect(wrong.filter((p) => p.kind === "emergency" && p.expected === "FAIL")).toEqual([]);
  });
});

describe("CLI and blind firewall", () => {
  const cli = (...args: string[]) => spawnSync("bun", ["run", join(ROOT, "cli.ts"), ...args]);

  test("dev controls fail on every version and are refused under the firewall", () => {
    const controls = loadCasesFromPaths([CONTROLS]);
    expect(controls.map((c) => [c.split, c.dev_control])).toEqual([
      ["dev_control", true],
      ["dev_control", true],
    ]);
    const res = scoreSuiteAll(controls);
    for (const v of ["v1", "v2", "v3"] as const) {
      expect(res.confusion_matrix[v].true_positives).toBe(2);
    }
    const proc = cli("suite", "--scorer", "all", "--cases", CONTROLS, "--enforce-blind-firewall");
    expect(proc.status).toBe(2);
    expect(proc.stderr.toString()).toContain("E_BLIND_FIREWALL");
  });

  test("suite writes JSON and Markdown for all versions", () => {
    const tmp = mkdtempSync(join(tmpdir(), "c3-cli-"));
    try {
      const out = join(tmp, "all.json");
      const diff = join(tmp, "diff.md");
      const proc = cli("suite", "--scorer", "all", "--cases", DEV, "--enforce-blind-firewall", "--out", out, "--diff-out", diff);
      expect(proc.status).toBe(0);
      expect(JSON.parse(readFileSync(out, "utf8")).confusion_matrix.v3.false_negatives).toBe(0);
      expect(readFileSync(diff, "utf8")).toContain("FP_FIXED_BY_V3");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
