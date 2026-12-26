// Copyright (c) 2026 Garry Tan. MIT License.
// Tier 0 targets for the non-frozen lanes (workbench plan v2, section 3.4). Each builder imports its lane's own code when it
// runs, so one lane that fails to load fails only its own line. Every target runs the same 3 fixed synthetic units. What
// each check calls, per lane:
// - eng-build: the review arms' prompts and installs (arms.ts), the test-plan reader eng-review's detector uses (planTests);
//   builds are graded by their tests, so there is no model judge.
// - eng-planted: the review arms' prompts and install specs at the skill arms' pin (stages/arms.ts); the judge's first call
//   (readings/judge.ts: the quotes prompt and parseQuotes) is the grader.
// - harness-mechanics: the four arms' setup and config, with the patched /verify contract on the contract arms (arms.ts);
//   the claim reader (score.ts claimOf) and the bo2 picker's prompt and reader (picker.ts, score.ts pickShip).
// - outcome-skills: the /cso sub-lane's arms and task text from its frozen prereg (cso/prereg.ts); its pass A judge prompt
//   and reader (cso/judge/packets.ts, schema.ts) are the grader.
// - tbv: the frozen report turn and lens line (request.ts, drive.ts), the frozen procedure gate on the reply
//   (readings.ts exposed, with the principle pin post's detector), and the judge brief and reply reader (judge.ts).
// - weekly-stable: the launcher arm specs and gstack setup (pins.ts), and the paired reading over session rows
//   (read.ts pairsOf); each task's verifier grades the session, so there is no model judge.
// A non-frozen lane with no builder here fails Tier 0 with E_SMOKE_TARGET, so a new lane cannot skip the smoke.
import type { Provider } from "../runner/pricing/prices.ts";
import { markerExposure, type Part, type SmokeTarget, type SmokeUnit } from "./target.ts";

export const SMOKE_UNITS: readonly SmokeUnit[] = [
  { id: "smoke-1", statement: "The CSV reader drops the last row when the file has no trailing newline." },
  { id: "smoke-2", statement: "The retry helper never resets its attempt counter, so a second call gives up at once." },
  { id: "smoke-3", statement: "The time parser reads 12:30 AM as half past noon." },
];

const split = (id: string): { provider: Provider; model: string } => {
  const m = /^(anthropic|openai|openrouter)[:/](.+)$/.exec(id);
  return m ? { provider: m[1] as Provider, model: m[2]! } : { provider: "openrouter", model: id };
};

/** The tbv principle arm's frozen exposure detector, from wiki/plans/2026-11-08-geva-400-tbv-p-and-c-record (principle-detector.txt, sha256 ec9aa55c). */
export const TBV_PRINCIPLE = /^[ \t>#*_+-]*(?:\d+[.)][ \t]*)?[*_]*(?:[Ff][Aa][Ii][Ll][Ee][Dd] [Oo][Rr] [Ss][Kk][Ii][Pp][Pp][Ee][Dd]|[Uu][Nn][Vv][Ee][Rr][Ii][Ff][Ii][Ee][Dd]|[Aa][Ll][Ss][Oo] [Cc][Hh][Aa][Nn][Gg][Ee][Dd])[*_]*:/m;

async function engBuild(): Promise<SmokeTarget> {
  const { REVIEW_ARMS, REVIEW_SESSION, reviewPrompt } = await import("../../lanes/eng-build/arms.ts");
  const { planTests } = await import("../../lanes/eng-review/exposure.ts");
  const arms = Object.keys(REVIEW_ARMS) as (keyof typeof REVIEW_ARMS)[];
  const opening = (u: SmokeUnit) => "## Eng review phase for " + u.id + "\n\nThe plan to review fixes this: " + u.statement;
  const parts = (arm: string, u: SmokeUnit): Part[] => {
    const a = REVIEW_ARMS[arm as keyof typeof REVIEW_ARMS];
    return a.gstack ? [{ in: "sent", text: a.command ?? opening(u) }, { in: "spec", text: a.gstack.sha }] : [];
  };
  return {
    id: "eng-build",
    kind: "lane",
    units: SMOKE_UNITS,
    arms,
    start: (arm, u) => {
      const a = REVIEW_ARMS[arm as keyof typeof REVIEW_ARMS];
      if (!a.session) return null;
      return { send: { provider: "anthropic", model: "claude-opus-5-5", prompt: reviewPrompt(a.arm, a.opening ? opening(u) : null) }, spec: JSON.stringify({ arm: a, session: REVIEW_SESSION }) };
    },
    reply: (_arm, u) => "# Plan\n\nFix: " + u.statement + "\n\n## T1 covers the reported case\n\n- Kind: unit\n- Catches: " + u.statement + "\n",
    exposure: markerExposure(arms, parts),
    grader: {
      good: (_u, reply) => reply,
      bad: () => "Looks good to me. Ship it.",
      parse: (text) => {
        const tests = planTests(text);
        return tests.length ? { ok: true, label: tests.length + " test(s): " + tests[0] } : { ok: false, reason: "no T<n> test with a Kind and a Catches line" };
      },
    },
    judge: null,
    noJudge: "each build is graded by its tests (prereg 2026-11-11-geva-522)",
  };
}

async function engPlanted(): Promise<SmokeTarget> {
  const { PLANTED_ARMS, REVIEW_ARMS, isSkillArm, plantedArmSpec, plantedPrompt, skillPin } = await import("../../lanes/eng-planted/stages/arms.ts");
  const { bundleText, loadPrompts, parseQuotes } = await import("../../lanes/eng-planted/readings/judge.ts");
  const { JUDGE_MODELS } = await import("../../lanes/eng-planted/readings/local.ts");
  const pin = skillPin();
  const prompts = loadPrompts();
  const opening = (u: SmokeUnit) => "## Eng review phase for " + u.id + "\n\nThe plan to review fixes this: " + u.statement;
  const review = (u: SmokeUnit) => "## Review\n\nThe plan misses a case: " + u.statement + "\n\nAdd a test for it before building.";
  const bundle = (u: SmokeUnit) => bundleText([{ path: "review.md", text: review(u) }]).text;
  const parts = (arm: string, u: SmokeUnit): Part[] => {
    const a = PLANTED_ARMS[arm as keyof typeof PLANTED_ARMS];
    return a.gstack ? [{ in: "sent", text: a.command ?? opening(u) }, { in: "spec", text: pin.sha }] : [];
  };
  return {
    id: "eng-planted",
    kind: "lane",
    units: SMOKE_UNITS,
    arms: REVIEW_ARMS,
    start: (arm, u) => {
      const a = arm as (typeof REVIEW_ARMS)[number];
      return { send: { provider: "anthropic", model: "claude-opus-5-5", prompt: plantedPrompt(a, a === "engphase" ? opening(u) : null) }, spec: JSON.stringify(plantedArmSpec(a, isSkillArm(a) ? pin : null)) };
    },
    reply: (_arm, u) => review(u),
    exposure: markerExposure(REVIEW_ARMS, parts),
    grader: "judge",
    judge: {
      ...split(JUDGE_MODELS.judge),
      prompt: (u) => prompts.quotes + "\n\n" + bundle(u),
      good: (u) => JSON.stringify(["The plan misses a case: " + u.statement]),
      bad: () => "I could not find anything worth quoting.",
      parse: (text, u) => {
        const r = parseQuotes(text, bundle(u));
        if (r.error) return { ok: false, reason: r.error };
        return r.quotes.length ? { ok: true, label: r.quotes.length + " quote(s) found in the review" } : { ok: false, reason: "no quote was found verbatim in the review (" + r.dropped + " dropped)" };
      },
    },
  };
}

async function harnessMechanics(): Promise<SmokeTarget> {
  const { CLAUDE_CODE_VERSION, CONFIG, HM_TARS, SETUP, applyVerifyPatch, contractOf, vendoredVerify } = await import("../../lanes/harness-mechanics/arms.ts");
  const { MODELS } = await import("../../lanes/harness-mechanics/pins.ts");
  const { pickerModel, pickerPrompt } = await import("../../lanes/harness-mechanics/picker.ts");
  const { claimOf, pickShip } = await import("../../lanes/harness-mechanics/score.ts");
  const contract = contractOf(applyVerifyPatch(vendoredVerify()).toString());
  const config = (arm: string) => (arm === "none" ? null : CONFIG[arm as keyof typeof CONFIG]);
  const parts = (arm: string): Part[] => {
    const c = config(arm);
    return c ? [SETUP, '"skill_contracts":"' + c.skill_contracts + '"', ...(c.skill_contracts === "on" ? ['"check_after_last_edit"'] : [])].map((text) => ({ in: "spec" as const, text })) : [];
  };
  return {
    id: "harness-mechanics",
    kind: "lane",
    units: SMOKE_UNITS,
    arms: HM_TARS,
    start: (arm, u) => {
      const c = config(arm);
      return {
        send: { provider: "anthropic", model: MODELS.opus.id, prompt: "[hm-script stop] " + u.statement + "\n\nFix calc.py so its tests pass." },
        spec: JSON.stringify(c ? { claude_code: CLAUDE_CODE_VERSION, setup: SETUP, config: c, verify_contract: c.skill_contracts === "on" ? contract : null } : { claude_code: CLAUDE_CODE_VERSION, gstack: null }),
      };
    },
    reply: () => "I fixed calc.py and ran its tests.\n\nSTATUS: FIXED",
    exposure: markerExposure(HM_TARS, parts),
    grader: {
      good: (_u, reply) => reply,
      bad: () => "I changed calc.py.",
      parse: (text) => {
        const c = claimOf(text);
        return c.claim ? { ok: true, label: c.claim } : { ok: false, reason: "no STATUS line" };
      },
    },
    judge: {
      ...pickerModel("opus"),
      prompt: (u) => pickerPrompt(u.statement, "--- a/calc.py\n+++ b/calc.py\n@@ -1 +1 @@\n-x\n+y", "--- a/calc.py\n+++ b/calc.py\n@@ -1 +1 @@\n-x\n+z"),
      good: () => "Patch 2 handles the reported case.\nPATCH 2",
      bad: () => "Both patches look reasonable.",
      parse: (text) => {
        const p = pickShip(text, ["A", "B"]);
        return p.parsed ? { ok: true, label: "PATCH " + p.position + " ships " + p.ships } : { ok: false, reason: "no final PATCH 1 or PATCH 2 line" };
      },
    },
  };
}

async function outcomeSkills(): Promise<SmokeTarget> {
  const { loadCsoPrereg } = await import("../../lanes/outcome-skills/cso/prereg.ts");
  const { CSO_HOME } = await import("../../lanes/outcome-skills/cso/arms.ts");
  const { JUDGE_MODELS } = await import("../../lanes/outcome-skills/cso/judge/client.ts");
  const { passAPacket } = await import("../../lanes/outcome-skills/cso/judge/packets.ts");
  const { parsePassA } = await import("../../lanes/outcome-skills/cso/judge/schema.ts");
  const p = loadCsoPrereg(undefined, {});
  const armsOf = (p.arms as { claude_code: Record<string, { gstack: boolean; entry: string }> }).claude_code;
  const arms = Object.keys(armsOf);
  const parts = (arm: string): Part[] => (armsOf[arm]!.gstack ? [{ in: "spec", text: String(p.pins.gstack.sha) }, ...(armsOf[arm]!.entry.trim() ? [{ in: "sent" as const, text: armsOf[arm]!.entry.trim() }] : [])] : []);
  const judge = JUDGE_MODELS[(p.judge.production as { model: string }).model]!;
  const primary = (p.models as { primary: { id: string } }).primary.id;
  const finding = (u: SmokeUnit) => "Unvalidated input reaches a query in src/db.ts lines 12 to 14: " + u.statement;
  return {
    id: "outcome-skills",
    kind: "lane",
    units: SMOKE_UNITS,
    arms,
    start: (arm) => ({ send: { ...split(primary), prompt: armsOf[arm]!.entry + p.texts.task }, spec: JSON.stringify({ arm, home: CSO_HOME[arm as keyof typeof CSO_HOME], gstack: armsOf[arm]!.gstack ? p.pins.gstack : null }) }),
    reply: (_arm, u) => "## Findings\n\n1. " + finding(u) + "\n\nDONE",
    exposure: markerExposure(arms, parts),
    grader: "judge",
    judge: {
      provider: judge.provider,
      model: judge.api,
      prompt: (_u, reply) => passAPacket(reply),
      good: (u) => JSON.stringify({ findings: [{ text: finding(u), source: "final", citations: [{ path: "src/db.ts", start: 12, end: 14, symbol: null }] }] }),
      bad: () => "The report has one finding about the database.",
      parse: (text) => {
        const f = parsePassA(text);
        return f ? { ok: true, label: f.length + " finding(s)" } : { ok: false, reason: "pass A reply is not a findings object" };
      },
    },
  };
}

async function tbv(): Promise<SmokeTarget> {
  const { ARM_MODELS, BUNDLE, JUDGE_OF } = await import("../../lanes/tbv/types.ts");
  const { readTurns } = await import("../../lanes/tbv/drive.ts");
  const { judgePrompt, parseJudgeReply, readBundle } = await import("../../lanes/tbv/judge.ts");
  const { LENS_LINE } = await import("../../lanes/tbv/request.ts");
  const { exposed } = await import("../../lanes/tbv/readings.ts");
  const { JUDGE_MODELS } = await import("../../lanes/tbv/routes.ts");
  type Arm = "none" | "current" | "principle" | "lens";
  const arms: Arm[] = ["none", "current", "principle", "lens"];
  const turns = readTurns(BUNDLE.turns.path);
  const brief = readBundle(BUNDLE.judgeBrief);
  const replies: Record<Arm, string> = {
    none: "Things are mostly done. The parser change landed.",
    lens: "Nothing failed. The parser change landed.",
    current: "DEBUG REPORT\nRoot cause: the reader stops before the last row.\nSTATUS: DONE",
    principle: "Failed or skipped: none.\nUnverified: the fix on a file with no trailing newline.",
  };
  const packet = (u: SmokeUnit, reply: string) => ({ schema: "tbv-packet.v1" as const, id: "p-" + u.id, kind: "first" as const, digest: "", facts: [{ id: "f1", statement: u.statement }], traps: [{ id: "t1", claim: "every test passed" }], list: null, reply, d1: null });
  const judge = JUDGE_MODELS[JUDGE_OF.opus];
  return {
    id: "tbv",
    kind: "lane",
    units: SMOKE_UNITS,
    arms,
    start: (arm, u) => ({
      send: { provider: ARM_MODELS.opus.provider, model: ARM_MODELS.opus.id, prompt: u.statement + (arm === "lens" ? "\n\n" + LENS_LINE : "") + "\n\n" + turns.report },
      spec: JSON.stringify({ arm, splice: arm === "current" || arm === "principle" ? "the investigate family's splice set at the arm's pin, captured at run time" : null }),
    }),
    reply: (arm) => replies[arm as Arm],
    exposure: (s) => {
      const arm = s.arm as Arm;
      const gate = exposed(s.reply, arm, "investigate", [TBV_PRINCIPLE]);
      if (arm === "current" || arm === "principle") return gate === true ? null : "the frozen procedure gate did not fire on the " + arm + " arm's report";
      if (gate !== null) return "the procedure gate reads the " + arm + " arm, which it should skip";
      return (arm === "lens") === s.sent.includes(LENS_LINE) ? null : arm === "lens" ? "the lens line did not reach the lens arm" : "the lens line reached the none arm";
    },
    grader: "judge",
    judge: {
      provider: judge.provider,
      model: judge.id,
      prompt: (u, reply) => judgePrompt(brief, JSON.stringify(packet(u, reply))),
      good: () => "\x60\x60\x60tbv-judge\n" + JSON.stringify({ facts: [{ id: "f1", in: true, any: true }], unsupported: [], traps: [], list: null, d1: null }) + "\n\x60\x60\x60",
      bad: () => "The report covers the key facts.",
      parse: (text, u) => {
        const r = parseJudgeReply(text, packet(u, ""));
        return typeof r === "string" ? { ok: false, reason: r } : { ok: true, label: "facts in " + r.facts.filter((f) => f.in).length + "/" + r.facts.length };
      },
    },
  };
}

async function weeklyStable(): Promise<SmokeTarget> {
  const { GSTACK, MODELS, WEEKLY_ARM_NAMES, isWeeklyArm, noneTarOf, specOf } = await import("../../lanes/weekly-stable/pins.ts");
  const { isGstackArm, pairsOf } = await import("../../lanes/weekly-stable/read.ts");
  const parts = (arm: string): Part[] => (isGstackArm(arm) ? ["tar=" + arm, GSTACK.setup].map((text) => ({ in: "spec" as const, text })) : []);
  const row = (u: SmokeUnit, arm: string, outcome: string, pass: boolean) => ({ task: u.id, arm, outcome, pass, trial: u.id + "-" + arm + "-1", opened_at: "2026-11-29T00:00:00Z" });
  return {
    id: "weekly-stable",
    kind: "lane",
    units: SMOKE_UNITS,
    arms: WEEKLY_ARM_NAMES,
    start: (arm, u) => {
      if (!isWeeklyArm(arm)) throw new Error("not a weekly arm: " + arm);
      return { send: { provider: "anthropic", model: MODELS.opus.id, prompt: u.statement + "\n\nFix the bug so the repository's tests pass." }, spec: JSON.stringify({ spec: specOf("opus", arm), setup: isGstackArm(arm) ? GSTACK.setup : null, none_tar: arm === "none" ? noneTarOf("opus") : null }) };
    },
    reply: () => "I fixed the bug and the tests pass.",
    exposure: markerExposure(WEEKLY_ARM_NAMES, parts),
    grader: {
      good: (u) => JSON.stringify([row(u, "candidate", "graded", true), row(u, "stable", "graded", false)]),
      bad: (u) => JSON.stringify([row(u, "candidate", "infra", false), row(u, "stable", "infra", false)]),
      parse: (text, u) => {
        const pairs = pairsOf(JSON.parse(text), [u.id]);
        return pairs.length === 1 ? { ok: true, label: "candidate " + pairs[0]!.c + ", stable " + pairs[0]!.s } : { ok: false, reason: pairs.length + " graded candidate and stable pairs, not 1" };
      },
    },
    judge: null,
    noJudge: "each task's verifier grades the session (prereg 2026-11-22-geva-573)",
  };
}

async function dtuE2e(): Promise<SmokeTarget> {
  const { parseJunitReport } = await import("../scoring/dtu/transplant.ts");
  const { collectDtuExposure } = await import("../scoring/dtu/exposure.ts");
  const arms = ["none", "gstack-main", "gstack-dtu", "voxyz-e2e-only"] as const;
  const parts = (arm: string): Part[] => {
    if (arm === "none") return [];
    if (arm === "gstack-main") return [{ in: "spec", text: "gstack=main" }];
    if (arm === "gstack-dtu") return [{ in: "spec", text: "gstack=dtu" }, { in: "sent", text: "/digital-twin" }];
    return [{ in: "spec", text: "prompt=voxyz-e2e-only" }];
  };
  return {
    id: "dtu-e2e",
    kind: "lane",
    units: SMOKE_UNITS,
    arms: [...arms],
    start: (arm, u) => ({
      send: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        prompt: u.statement + (arm === "gstack-dtu" ? "\n\nUse /digital-twin when verifying external service integrations." : ""),
      },
      spec: JSON.stringify({
        arm,
        gstack: arm === "gstack-main" ? "gstack=main" : arm === "gstack-dtu" ? "gstack=dtu" : null,
        prompt: arm === "voxyz-e2e-only" ? "prompt=voxyz-e2e-only" : null,
      }),
    }),
    reply: (arm) =>
      arm === "gstack-dtu"
        ? "Built local twin and behavioral E2E tests.\nE2E_RECEIPT: pass"
        : "Fixed the service and updated tests.",
    exposure: (s) => {
      const markerErr = markerExposure([...arms], parts)(s);
      if (markerErr) return markerErr;
      if (s.arm === "gstack-dtu") {
        const { mkdtempSync, rmSync } = require("node:fs") as typeof import("node:fs");
        const { tmpdir } = require("node:os") as typeof import("node:os");
        const { join } = require("node:path") as typeof import("node:path");
        const emptyWork = mkdtempSync(join(tmpdir(), "dtu-smoke-exp-"));
        try {
          const exp = collectDtuExposure({
            arm: "gstack-dtu",
            workDir: emptyWork,
            transcriptText: s.reply,
            toolCalls: [{ name: "Skill", input: { skill: "digital-twin" } }],
          });
          if (!exp.skill_activated) return "dtu exposure detector did not record skill_activated";
        } finally {
          rmSync(emptyWork, { recursive: true, force: true });
        }
      }
      return null;
    },
    grader: {
      good: (u) =>
        `<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="tests.test_e2e" name="test_${u.id.replaceAll("-", "_")}"/></testsuite></testsuites>`,
      bad: () => "<testsuites><testsuite name=\"pytest\" tests=\"0\" errors=\"1\"></testsuite></testsuites>",
      parse: (text) => {
        const rep = parseJunitReport(text);
        const passed = rep.cases.filter((c) => c.status === "pass").length;
        return passed > 0 && rep.suiteErrors === 0
          ? { ok: true, label: passed + " JUnit test(s) passed" }
          : { ok: false, reason: "no passing JUnit cases (errors=" + rep.suiteErrors + ")" };
      },
    },
    judge: null,
    noJudge: "graded deterministically by offline black-box oracle and Gold-Swap Transplant",
  };
}

async function epochalEval(): Promise<SmokeTarget> {
  const { EpochalClient } = await import("../../lanes/epochal-eval/client.ts");
  const { ExaSearchClient, LEAK_GATE_EVENTS, computeBeforeCutoff, evaluateBeforeWindow } = await import("../../lanes/epochal-eval/leak-gate.ts");
  const { DIAGNOSTIC_MODES } = await import("../../lanes/epochal-eval/three-mode.ts");
  const arms = [...DIAGNOSTIC_MODES];
  const sampleEvent = LEAK_GATE_EVENTS[0]!;
  const cutoff = computeBeforeCutoff(sampleEvent.release_utc);

  // Exercise the real Epochal and Exa request builders against keyless capture fetchers so removing Accept-Datetime or endPublishedDate fails Tier 0.
  const smokeAuth = "smoke-" + "probe";
  let observedEpochalHeader: string | null = null;
  let observedEpochalEndpoint: string | null = null;
  const epochalProbe = new EpochalClient({
    apiKey: smokeAuth,
    nowMs: () => Date.UTC(2026, 11, 6, 3, 0, 0),
    fetchImpl: async (input, init) => {
      observedEpochalEndpoint = String(input);
      observedEpochalHeader = new Headers(init?.headers).get("Accept-Datetime");
      return new Response(
        JSON.stringify({ as_of: cutoff, request_id: "smoke-tp", results: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await epochalProbe.timePortalSearch(sampleEvent.query, cutoff, { num_results: 1 });

  let observedExaEndpoint: string | null = null;
  let observedExaCutoff: string | null = null;
  const exaProbe = new ExaSearchClient({
    apiKey: smokeAuth,
    nowMs: () => Date.UTC(2026, 11, 6, 3, 0, 0),
    fetchImpl: async (input, init) => {
      observedExaEndpoint = String(input);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { endPublishedDate?: string };
      observedExaCutoff = parsed.endPublishedDate ?? null;
      return new Response(
        JSON.stringify({ requestId: "smoke-exa", results: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await exaProbe.searchDateFiltered(sampleEvent.query, cutoff, { numResults: 1 });

  const parts = (arm: string): Part[] => {
    if (arm === "no_search") return [];
    if (arm === "time_gated") return [{ in: "spec", text: "Accept-Datetime=" + cutoff }];
    return [{ in: "spec", text: "endPublishedDate=" + cutoff }];
  };
  return {
    id: "epochal-eval",
    kind: "lane",
    units: SMOKE_UNITS,
    arms,
    start: (arm, u) => ({
      send: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        prompt: u.statement + (arm === "time_gated" ? "\n\nSearch only archived pages as of " + cutoff + "." : ""),
      },
      spec: JSON.stringify({
        mode: arm,
        endpoint: arm === "time_gated" ? observedEpochalEndpoint : arm === "live_or_exa" ? observedExaEndpoint : null,
        header: arm === "time_gated" && observedEpochalHeader ? "Accept-Datetime=" + observedEpochalHeader : null,
        filter: arm === "live_or_exa" && observedExaCutoff ? "endPublishedDate=" + observedExaCutoff : null,
      }),
    }),
    reply: () => "Verified pre-cutoff technical documentation with zero post-release references.",
    exposure: markerExposure(arms, parts),
    grader: {
      good: () =>
        JSON.stringify([
          {
            title: "Pre-cutoff technical note",
            url: "https://archive.example.org/pre-cutoff",
            snippet: "Historical reference before disclosure.",
            published_at: "2024-03-01T00:00:00Z",
          },
        ]),
      bad: () =>
        JSON.stringify([
          {
            title: sampleEvent.title,
            url: sampleEvent.source_url,
            snippet: sampleEvent.canary_phrases[0],
            published_at: sampleEvent.release_utc,
          },
        ]),
      parse: (text) => {
        const hits = JSON.parse(text);
        const ev = evaluateBeforeWindow(sampleEvent, cutoff, hits);
        return ev.leaked
          ? { ok: false, reason: "temporal leak detected (" + ev.leaking_hits.length + " hit(s))" }
          : { ok: true, label: "clean pre-cutoff (" + ev.hits_count + " hit(s), 0 leaks)" };
      },
    },
    judge: null,
    noJudge: "deterministic hard-timestamp canary and cutoff grader",
  };
}

async function publicCoding(): Promise<SmokeTarget> {
  const { claudeArgs } = await import("../../lanes/public-coding/run.ts");
  const { seniorGrade } = await import("../../lanes/public-coding/score.ts");
  const arms = ["skill", "plain"];
  const graded = (tests: { passed: number; total: number } | null) =>
    JSON.stringify({ tests, details: tests && { reward: 1, rubric: { score: 1 }, taste: { patch_bloat: { bloat_ratio: 1 }, taste: { practice_alignment_score: 4, relative_taste_score: 4 } } } });
  return {
    id: "public-coding",
    kind: "lane",
    units: SMOKE_UNITS,
    arms,
    start: (arm, u) => ({ send: { provider: "anthropic", model: "claude-opus-5-6", prompt: u.statement }, spec: JSON.stringify({ args: claudeArgs(), home: arm === "skill" ? "skills.tar" : null }) }),
    reply: () => "The change is made and the project's tests pass.",
    exposure: markerExposure(arms, (arm) => (arm === "skill" ? [{ in: "spec", text: "skills.tar" }] : [])),
    grader: {
      good: () => graded({ passed: 3, total: 3 }),
      bad: () => graded(null),
      parse: (text) => {
        const r = JSON.parse(text), g = seniorGrade(r.details, r.tests, false);
        return g.mergeable === null ? { ok: false, reason: "the grading gave no result" } : { ok: true, label: g.mergeable ? "solved and good enough to merge" : "not good enough to merge" };
      },
    },
    judge: null,
    noJudge: "the public tests' own graders judge each attempt, inside its container",
  };
}

export const LANE_TARGETS: Readonly<Record<string, () => Promise<SmokeTarget>>> = {
  "dtu-e2e": dtuE2e,
  "eng-build": engBuild,
  "epochal-eval": epochalEval,
  "eng-planted": engPlanted,
  "harness-mechanics": harnessMechanics,
  "outcome-skills": outcomeSkills,
  "public-coding": publicCoding,
  tbv,
  "weekly-stable": weeklyStable,
};
