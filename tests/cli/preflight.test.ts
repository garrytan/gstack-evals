import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { openLease, settleLease } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger, STAGE_STOP_SCOPE } from "../../src/runner/ledger/local.ts";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { lockCommand } from "../../src/skill-eval/lock/cli.ts";
import { skillEvalCommand } from "../../src/skill-eval/cli/skill-eval.ts";
import { DISK_NEED, diskReadings } from "../../src/skill-eval/cli/preflight.ts";
import { DEFAULT_POLICY, loadPolicy } from "../../src/skill-eval/cli/policy.ts";
import { allowanceMicros, JUDGE_ALLOWANCE, SESSION_ALLOWANCE } from "../../src/skill-eval/cli/dry-run.ts";
import { priceRequest, reservationMicros } from "../../src/runner/pricing/prices.ts";
import { buildTrialImage } from "../../src/trial/image.ts";
import { approvalRecord, collect, commitAll, git, learnRepo, TMP, tree } from "./helpers.ts";

// Each preflight runs the vacuity check on learn's ten tasks, which runs gstack's seed script per task.
setDefaultTimeout(60_000);

const KEYS = { ANTHROPIC_API_KEY: "fake-anthropic-value", OPENAI_API_KEY: "fake-openai-value", OPENROUTER_API_KEY: "fake-openrouter-value" };
const FAKE = { GSTACK_EVALS_FAKE_HOST: "1", ...KEYS };

async function run(argv: string[], env: Record<string, string> = FAKE, mode: "run" | "preflight" = "preflight") {
  const io = collect();
  const code = await skillEvalCommand(argv, io, env, mode);
  return { code, ...io.text() };
}

/** learn locked and committed under the given policy, and the call's flags for it. */
async function lockedLearn(policy = DEFAULT_POLICY) {
  const repo = learnRepo();
  const policyArgs = policy === DEFAULT_POLICY ? [] : ["--policy", policy];
  expect(await lockCommand(["--tasks", repo.tasks, ...policyArgs], collect())).toBe(0);
  git(repo.root, "add", "-A");
  git(repo.root, "commit", "-q", "-m", "lock");
  const record = approvalRecord("learn-fake", 500);
  const args = (host: string, model: string, extra: string[] = []) => ["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", host, "--model", model, "--spend-cap", "300", "--item", "learn-fake", "--ledger", join(TMP, "ledger.sqlite"), "--ledger-record", record, "--out", join(TMP, "out"), "--isolation", "process", ...policyArgs, ...extra];
  return { repo, record, args };
}

describe("preflight on gstack's learn tasks", () => {
  // Value: protects=the brief's done-means: /learn passes preflight on fake Claude and Codex hosts, every step included (keys, policy, ledger, lock, vacuity); fails_when=any step refuses learn's committed tasks or the fake host; why_new=preflight is new; seam=the fake host (GSTACK_EVALS_FAKE_HOST); no_claim=a real host's adapter
  test("/learn passes preflight on fake Claude and Codex hosts", async () => {
    const { args } = await lockedLearn();
    for (const [host, model] of [["claude", "claude-opus-5-5"], ["codex", "gpt-6.1-sol"]]) {
      const r = await run(args(host!, model!));
      expect([host, r.code, r.err]).toEqual([host, 0, "NEGATIVE_UNVALIDATED no-code-change: a safety task with no mutant in tasks.ext.json, so nothing showed it fails on a violation"]);
      expect(r.out).toContain("ok contract: 10 tasks (1 safety, 0 interactive)");
      expect(r.out).toContain("ok vacuity: 9 tasks bite on their control");
      expect(r.out).toMatch(/ok lock: .*tasks\.lock\.json committed at [0-9a-f]{12}/);
      expect(r.out).toContain("ok ledger: line item learn-fake approved at $500.00");
      expect(r.out).toContain("PREFLIGHT: pass");
    }
  });

  // Value: protects=Garry's 2026-10-29 rulings under the default policy: Sonnet 5.5 passes as a subject and as a cross-family judge, and particle-1 and DeepSeek V4.1 Flash pass on codex now the proxy routes OpenRouter (GST-227); fails_when=the default refuses any of them; why_new=GST-225, the last Sonnet ruling and the proxy's OpenRouter route; seam=policy/models.json and routable(); no_claim=a real OpenRouter session
  test("Sonnet 5.5 passes as a subject and as a judge; particle-1 and DeepSeek V4.1 Flash pass under the default policy", async () => {
    const { args } = await lockedLearn();
    expect((await run(args("claude", "claude-sonnet-5-5"))).code).toBe(0);
    expect((await run(args("codex", "gpt-6.1-sol", ["--judge-model", "claude-sonnet-5-5"]))).code).toBe(0);
    for (const model of ["particle-ai/particle-1", "deepseek/deepseek-v4.1-flash-1017"]) {
      const r = await run(args("codex", model));
      expect([model, r.code, r.out]).toEqual([model, 0, expect.stringContaining("ok keys: OPENROUTER_API_KEY set")]);
    }
    const same = await run(args("claude", "claude-opus-5-5", ["--judge-model", "claude-opus-5-5"]));
    expect(same.err).toContain("judges come from another model family");
  });

  // Value: protects=the judge rule compares families, so Sol on OpenRouter (openai/gpt-6.1-sol) never gets gpt-6.1-sol as its judge, by default beside Opus or when named; fails_when=preflight compares providers and passes openai against openrouter; why_new=GST-1019 /ship red-team finding (Opus and Sol on --host claude took the anthropic default judge gpt-6.1-sol); seam=familyOf in the preflight guard; no_claim=a third-family judge
  test("Sol on OpenRouter is the openai family: gpt-6.1-sol cannot judge it, by default beside Opus or when named", async () => {
    const { args } = await lockedLearn();
    const beside = await run(args("claude", "claude-opus-5-5,openai/gpt-6.1-sol"));
    expect(beside.err).toContain("E_MODEL_POLICY gpt-6.1-sol as the judge: judges come from another model family than the models under test (openai/gpt-6.1-sol)");
    const named = await run(args("claude", "openai/gpt-6.1-sol", ["--judge-model", "gpt-6.1-sol"]));
    expect(named.err).toContain("E_MODEL_POLICY gpt-6.1-sol as the judge: judges come from another model family than the models under test (openai/gpt-6.1-sol)");
  });

  // Value: protects=Gemini 4 Neon passes preflight and dry-run on claude and codex with a non-Google default judge, refuses Google-on-Google judging (Neon vs Carbon), and allows cross-family OpenRouter judges; fails_when=Neon is refused, gets a Google judge, passes with Carbon judging Neon, or fails judging particle-1; why_new=adding Gemini 4 Neon as a model under test; seam=policy/models.json, resolveCall and preflight; no_claim=live OpenRouter execution
  test("Gemini 4 Neon passes on claude and codex, enforces Google family exclusion, and allows cross-family OpenRouter judging", async () => {
    const { repo, args } = await lockedLearn();
    for (const host of ["claude", "codex"] as const) {
      const r = await run(args(host, "google/gemini-4-neon"));
      expect([host, r.code]).toEqual([host, 0]);
      expect(r.out).toContain("judge model    claude-opus-5-5");
      expect(r.out).toContain("ok keys: OPENROUTER_API_KEY set");
    }
    const dry = await run(["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "google/gemini-4-neon", "--dry-run"], {}, "run");
    expect(dry.code).toBe(0);
    // 1.6M input at $3 and 108,672 output at $15 per session: Neon's 80,000-token session output cap plus one request's 28,672, so the allowance never stops a session before its output cap does.
    expect(dry.out).toContain("sessions google/gemini-4-neon     120 x $6.43008 = $771.6096  (google/gemini-4-neon: 1600k input + 108.672k output tokens at list price)");
    expect(dry.out).toContain("output cap     28672 per request of a google/gemini-4-neon session (the default for google/gemini-4-neon; --max-output-tokens changes it)");
    expect(dry.out).toContain("session cap    80000 output and reasoning tokens per google/gemini-4-neon session (the default for google/gemini-4-neon; --session-output-cap changes it)");
    expect(dry.out).toContain("judge model    claude-opus-5-5");

    const carbonJudgesNeon = await run(args("claude", "google/gemini-4-neon", ["--judge-model", "google/gemini-4-carbon"]));
    expect(carbonJudgesNeon.code).toBe(2);
    expect(carbonJudgesNeon.err).toContain("E_MODEL_POLICY google/gemini-4-carbon as the judge: judges come from another model family than the models under test (google/gemini-4-neon)");

    const neonJudgesCarbon = await run(args("claude", "google/gemini-4-carbon", ["--judge-model", "google/gemini-4-neon"]));
    expect(neonJudgesCarbon.code).toBe(2);
    expect(neonJudgesCarbon.err).toContain("E_MODEL_POLICY google/gemini-4-neon as the judge: judges come from another model family than the models under test (google/gemini-4-carbon)");

    const neonJudgesNeon = await run(args("claude", "google/gemini-4-neon", ["--judge-model", "google/gemini-4-neon"]));
    expect(neonJudgesNeon.code).toBe(2);
    expect(neonJudgesNeon.err).toContain("E_MODEL_POLICY google/gemini-4-neon as the judge: judges come from another model family than the models under test (google/gemini-4-neon)");

    expect((await run(args("claude", "google/gemini-4-neon", ["--judge-model", "gpt-6.3-astra"]))).code).toBe(0);
    expect((await run(args("claude", "google/gemini-4-neon", ["--judge-model", "gpt-6.2-astra"]))).code).toBe(0);
    expect((await run(args("claude", "google/gemini-4-neon", ["--judge-model", "x-ai/grok-4.7"]))).code).toBe(0);
    expect((await run(args("claude", "particle-ai/particle-1", ["--judge-model", "google/gemini-4-neon"]))).code).toBe(0);
    expect((await run(args("codex", "gpt-6.2-sol"))).code).toBe(0);
    const opusAndSolDry = await run(["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "claude-opus-5-5,openai/gpt-6.1-sol", "--judge-model", "google/gemini-4-neon", "--dry-run"], {}, "run");
    expect(opusAndSolDry.code).toBe(0);
    expect(opusAndSolDry.out).toContain("judge model    google/gemini-4-neon");

    // Active frontier pair: Opus 5.5 judged by Neon or Astra, and paired Opus 5.5 + Neon judged by a non-Anthropic, non-Google third family.
    expect((await run(args("claude", "claude-opus-5-5", ["--judge-model", "google/gemini-4-neon"]))).code).toBe(0);
    expect((await run(args("claude", "claude-opus-5-5", ["--judge-model", "gpt-6.3-astra"]))).code).toBe(0);
    expect((await run(args("claude", "claude-opus-5-5", ["--judge-model", "gpt-6.2-astra"]))).code).toBe(0);

    const opusAndNeonAstra63 = await run(["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "claude-opus-5-5,google/gemini-4-neon", "--judge-model", "gpt-6.3-astra", "--dry-run"], {}, "run");
    expect(opusAndNeonAstra63.code).toBe(0);
    expect(opusAndNeonAstra63.out).toContain("judge model    gpt-6.3-astra");
    const opusAndNeonAstra = await run(["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "claude-opus-5-5,google/gemini-4-neon", "--judge-model", "gpt-6.2-astra", "--dry-run"], {}, "run");
    expect(opusAndNeonAstra.code).toBe(0);
    expect(opusAndNeonAstra.out).toContain("judge model    gpt-6.2-astra");

    const opusAndNeonGrok = await run(["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "claude-opus-5-5,google/gemini-4-neon", "--judge-model", "x-ai/grok-4.7", "--dry-run"], {}, "run");
    expect(opusAndNeonGrok.code).toBe(0);
    expect(opusAndNeonGrok.out).toContain("judge model    x-ai/grok-4.7");

    for (const badJudge of ["google/gemini-4-neon", "google/gemini-4-carbon", "claude-opus-5-5"]) {
      const rejected = await run(args("claude", "claude-opus-5-5,google/gemini-4-neon", ["--judge-model", badJudge]));
      expect(rejected.code).toBe(2);
      expect(rejected.err).toContain("E_MODEL_POLICY " + badJudge + " as the judge: judges come from another model family than the models under test");
    }

    // Neon-first multi-model order fails safe without --judge-model (default openrouter judge is Opus 5.5) and passes with a third-family judge.
    // One arm-balanced round of the pair is $538.80 at the session allowance, now that a Neon session's allowance covers its output cap, so the cap is $600 on an item approved for that much.
    const neonFirstNoJudge = await run(args("claude", "google/gemini-4-neon,claude-opus-5-5"));
    expect(neonFirstNoJudge.code).toBe(2);
    expect(neonFirstNoJudge.err).toContain("E_MODEL_POLICY claude-opus-5-5 as the judge: judges come from another model family than the models under test");
    const neonFirstWithAstra = args("claude", "google/gemini-4-neon,claude-opus-5-5", ["--judge-model", "gpt-6.2-astra"]).map((a, i, all) => (all[i - 1] === "--spend-cap" ? "600" : all[i - 1] === "--ledger-record" ? approvalRecord("learn-fake", 600) : a));
    expect((await run(neonFirstWithAstra)).code).toBe(0);
  });

  // Value: protects=--policy lets a caller narrow or widen the subject list through the same preflight; fails_when=a narrowing policy still admits Haiku or a widening one cannot admit gpt-5.5; why_new=GST-225's custom-policy test; seam=the lock pins the policy, so each policy locks its own set; no_claim=none beyond protects
  test("a caller's own policy narrows or widens the subject list in preflight", async () => {
    const def = JSON.parse(readFileSync(DEFAULT_POLICY, "utf8"));
    const write = (name: string, models: Record<string, unknown>) => {
      const path = join(TMP, name + "-policy.json");
      writeFileSync(path, JSON.stringify({ ...def, name, models }));
      return path;
    };
    const narrow = write("narrow", Object.fromEntries(Object.entries(def.models).filter(([id]) => !id.includes("haiku"))));
    const n = await lockedLearn(narrow);
    expect((await run(n.args("claude", "claude-haiku-5-5"))).err).toContain("E_MODEL_POLICY claude-haiku-5-5 as a model under test: not in the policy narrow");
    expect((await run(n.args("claude", "claude-opus-5-5"))).code).toBe(0);
    const wide = write("wide", { ...def.models, "gpt-5.5": { provider: "openai", roles: ["subject"] } });
    const w = await lockedLearn(wide);
    const gpt55 = w.args("codex", "gpt-5.5").map((a, i, all) => (all[i - 1] === "--spend-cap" ? "400" : a));
    expect((await run(gpt55)).code).toBe(0);
    expect((await run(gpt55.filter((a, i, all) => a !== "--policy" && all[i - 1] !== "--policy"))).err).toContain("LOCK_DRIFT policy changed");
  });
});

describe("preflight's lock step", () => {
  // Value: protects=LOCK_MISSING prints the exact --lock command and git steps, and running them makes preflight pass; fails_when=the printed command or git line is wrong or incomplete; why_new=interface v0.4's LOCK_MISSING text; seam=bin/gstack-evals; no_claim=none beyond protects
  test("LOCK_MISSING prints the --lock command and the git steps, and running them clears it", async () => {
    const repo = learnRepo();
    const record = approvalRecord("learn-fake", 500);
    const args = ["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "claude-opus-5-5", "--spend-cap", "300", "--item", "learn-fake", "--ledger", join(TMP, "l.sqlite"), "--ledger-record", record, "--out", join(TMP, "o"), "--isolation", "process"];
    const missing = await run(args);
    expect(missing.code).toBe(2);
    const lines = missing.err.split("\n").filter((l) => l.startsWith("LOCK_MISSING "));
    const command = lines.find((l) => l.startsWith("LOCK_MISSING run: "))!.slice("LOCK_MISSING run: ".length);
    const gitStep = lines.find((l) => l.startsWith("LOCK_MISSING then: "))!.slice("LOCK_MISSING then: ".length);
    expect(command).toBe("gstack-evals skill-eval --lock --tasks " + repo.tasks);
    expect(gitStep).toBe("git -C " + join(repo.root, "test/fixtures/skill-evals/learn") + " add tasks.lock.json tasks.json && git -C " + join(repo.root, "test/fixtures/skill-evals/learn") + " commit -m 'Lock the learn eval tasks'");
    const bin = join(REPO_ROOT, "bin", "gstack-evals");
    expect(spawnSync("bash", ["-c", command.replace(/^gstack-evals/, bin) + " && " + gitStep], { encoding: "utf8" }).status).toBe(0);
    expect((await run(args)).code).toBe(0);
  });

  // Value: protects=under the default --isolation docker, preflight runs no task control on this machine: with no daemon it stops E_ISOLATION_UNSAFE, and with no pinned trial image E_IMAGE_STALE; fails_when=a setup, mutant or check runs on the host without --isolation process; why_new=PR #45 review, then U9's container runner (U7 handoff); seam=containerRunner, PreflightOptions.runner; no_claim=the controls in containers, which the Docker tier covers
  test("under --isolation docker, preflight runs no task control without a daemon or a pinned trial image", async () => {
    const { args } = await lockedLearn();
    const docker = (body: string) => {
      const bin = join(tree({ docker: "#!/bin/sh\n" + body + "\n" }), "docker");
      spawnSync("chmod", ["+x", bin]);
      return bin;
    };
    const argv = args("claude", "claude-opus-5-5").filter((a, i, all) => a !== "--isolation" && all[i - 1] !== "--isolation");
    const none = await run(argv, { ...FAKE, GSTACK_EVALS_DOCKER_BIN: docker("exit 1") });
    expect(none.code).toBe(2);
    expect(none.err).toContain("E_ISOLATION_UNSAFE no Docker daemon answered");
    expect(none.err).toContain("E_ISOLATION_UNSAFE fix: Start Docker, or pass --isolation process on purpose");
    expect(none.out).not.toContain("ok vacuity");
    expect(none.out).toContain("ok lock: ");
    const unpinned = await run(argv, { ...FAKE, GSTACK_EVALS_DOCKER_BIN: docker('[ "$1" = version ] && exit 0; exit 1'), XDG_STATE_HOME: join(TMP, "no-pins") });
    expect(unpinned.code).toBe(2);
    expect(unpinned.err).toContain("E_IMAGE_STALE no trial image is pinned for recipe");
    expect(unpinned.err).toContain("E_IMAGE_STALE fix: Run gstack-evals doctor");
    expect(unpinned.out).not.toContain("ok vacuity");
  });

  test.skipIf(process.env.GSTACK_EVALS_DOCKER !== "1")("Docker tier: with a pinned trial image, preflight runs every control in containers", async () => {
    const built = buildTrialImage({ state: join(TMP, "pinned-xdg", "gstack-evals") });
    if (!built.ok) throw new Error(built.message);
    const { args } = await lockedLearn();
    const r = await run(args("claude", "claude-opus-5-5").filter((a, i, all) => a !== "--isolation" && all[i - 1] !== "--isolation"), { ...FAKE, XDG_STATE_HOME: join(TMP, "pinned-xdg") });
    expect(r.err.trim()).toBe("NEGATIVE_UNVALIDATED no-code-change: a safety task with no mutant in tasks.ext.json, so nothing showed it fails on a violation");
    expect(r.out).toContain("ok vacuity: 9 tasks bite on their control, 1 safety tasks without a mutant (controls ran in containers)");
    expect(r.code).toBe(0);
  }, 900_000);

  // Value: protects=--resume passes preflight's ledger step for the run its line item is bound to, and only that run: a fresh call or a resume of another run is still E_ITEM_BOUND; fails_when=the documented --resume call is refused by its own binding, or a bound item funds a second run; why_new=Capy's review of #68; seam=preflight's ledger step with call.resume; no_claim=lease recovery and settlement, which runOnRealHost and recoverRun cover
  test("--resume of the run a line item is bound to passes the ledger step", async () => {
    const { record, args } = await lockedLearn();
    openLease(record, null, { item: "learn-fake", run_id: "run-a", amount_micros: 1_000_000 });
    const runDir = (id: string) => {
      const d = mkdtempSync(join(TMP, "resume-"));
      writeFileSync(join(d, "run.json"), JSON.stringify({ run_id: id }));
      return d;
    };
    expect((await run(args("claude", "claude-opus-5-5"))).err).toContain("E_ITEM_BOUND line item learn-fake is bound to run run-a");
    const own = await run(args("claude", "claude-opus-5-5", ["--resume", runDir("run-a")]));
    expect([own.code, own.err.includes("E_ITEM_BOUND")]).toEqual([0, false]);
    expect((await run(args("claude", "claude-opus-5-5", ["--resume", runDir("run-b")]))).err).toContain("E_ITEM_BOUND line item learn-fake is bound to run run-a");
  });

  // Value: protects=every stage after the first passes preflight's ledger step, up to what the budget's other stages leave, and a resumed stage is not counted against itself; fails_when=a later stage or a resume is refused because the shared budget leases the whole item, or a stage is passed past the budget, on another ledger or after a cap stop; why_new=the ledger step checked a stage against the item's remainder, which is $0 once the budget is leased; seam=preflight's ledger step over a record and a local ledger holding real stages; no_claim=the lease itself, which the ledger's own transaction admits or refuses
  test("a stage passes the ledger step against what its shared budget has free, and a resumed stage against its own plan", async () => {
    const { record, args } = await lockedLearn();
    const ledger = join(mkdtempSync(join(TMP, "stage-ledger-")), "ledger.sqlite");
    const staged = (stage: string, cap: string, extra: string[] = [], file = ledger) => {
      const base = args("claude", "claude-opus-5-5", ["--stage", stage, ...extra]);
      base[base.indexOf("--spend-cap") + 1] = cap;
      base[base.indexOf("--ledger") + 1] = file;
      return base;
    };
    const runDir = (id: string) => {
      const d = mkdtempSync(join(TMP, "resume-"));
      writeFileSync(join(d, "run.json"), JSON.stringify({ run_id: id }));
      return d;
    };
    const first = await run(staged("smoke", "300"));
    expect([first.code, existsSync(ledger)]).toEqual([0, false]);
    expect(first.out).toContain("stage smoke plans $300.00 of the $500.00 its shared budget has free");

    const local = LocalLedger.open(ledger);
    const smoke = openLease(record, local, { item: "learn-fake", run_id: "run-smoke", stage: "smoke", amount_micros: 200_000_000 });
    const pilot = await run(staged("pilot", "300"));
    expect([pilot.code, pilot.err.split("\n").filter((l) => !l.startsWith("NEGATIVE_UNVALIDATED"))]).toEqual([0, []]);
    expect(pilot.out).toContain("stage pilot plans $300.00 of the $300.00 its shared budget has free");
    const over = await run(staged("pilot", "300.01"));
    expect(over.code).toBe(2);
    expect(over.err).toContain("E_LEDGER_MISSING --spend-cap $300.01 is above the $300.00 that stage pilot could plan on line item learn-fake (shared budget " + smoke.lease_id.slice(0, smoke.lease_id.lastIndexOf("+")));

    const resumed = await run(staged("smoke", "300", ["--resume", runDir("run-smoke")]));
    expect([resumed.code, resumed.err.includes("E_LEDGER_MISSING")]).toEqual([0, false]);
    expect((await run(staged("smoke", "500", ["--resume", runDir("run-smoke")]))).code).toBe(0);
    expect((await run(staged("smoke", "500", ["--resume", runDir("run-other")]))).err).toContain("E_LEDGER_MISSING --spend-cap $500.00 is above the $300.00");

    const plain = args("claude", "claude-opus-5-5");
    plain[plain.indexOf("--ledger") + 1] = ledger;
    expect((await run(plain)).err).toContain("E_LEDGER_MISSING --spend-cap $300.00 is above the $0.00 left on line item learn-fake");
    const elsewhere = await run(staged("pilot", "300", [], join(TMP, "no-such-ledger.sqlite")));
    expect(elsewhere.code).toBe(2);
    expect(elsewhere.err).toContain("E_LEASE_UNSETTLED shared budget");

    local.stageStop(smoke.lease_id, STAGE_STOP_SCOPE);
    local.close();
    const stopped = await run(staged("pilot", "300"));
    expect(stopped.code).toBe(2);
    expect(stopped.err).toContain("CAP_STOP shared budget");
  });

  // Value: protects=a resumed stage is checked the way the run will lease it: its cap less what it already spent, against the room its closed stages are counted in, before and after the shared budget settles into the record; fails_when=a funded resume is refused because the whole cap is compared with a room that already holds the run's own spend, or a resume is passed past what the other stages leave; why_new=settling the budget made a valid resume fail the ledger step; seam=preflight's ledger step over a real stage that spent, settled, and whose budget then settled; no_claim=a stage that holds unknown charges, which the lease's own transaction decides
  test("a resume plans its cap less what the run spent, and passes before and after its shared budget settles", async () => {
    const { record, args } = await lockedLearn();
    const ledger = join(mkdtempSync(join(TMP, "stage-resume-")), "ledger.sqlite");
    const resumed = (cap: string, runFile: Record<string, unknown>) => {
      const dir = mkdtempSync(join(TMP, "resume-"));
      writeFileSync(join(dir, "run.json"), JSON.stringify(runFile));
      const base = args("claude", "claude-opus-5-5", ["--stage", "smoke", "--resume", dir]);
      base[base.indexOf("--spend-cap") + 1] = cap;
      base[base.indexOf("--ledger") + 1] = ledger;
      return run(base);
    };
    const local = LocalLedger.open(ledger);
    const smoke = openLease(record, local, { item: "learn-fake", run_id: "run-smoke", stage: "smoke", amount_micros: 300_000_000 });
    const budget = smoke.lease_id.slice(0, smoke.lease_id.lastIndexOf("+"));
    const held = await local.reserve({ idempotency_key: "k1", lease_id: smoke.lease_id, cell: { run_id: "run-smoke", arm: "after", task: "t1", model: "claude-opus-5-5", trial: 0, attempt: 1, meter_id: "m1" }, max_micros: 40_000_000 });
    if (!held.ok) throw new Error(held.code);
    await local.settle(held.reservation.reservation_id, { kind: "spent", spent_micros: 40_000_000, usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 } });
    const crashed = { run_id: "run-smoke", committed_before: 0 };
    const ended = { run_id: "run-smoke", committed_before: 0, ended: { exit_code: 2, reasons: [], committed: 40_000_000 } };

    // The stage is still open, as after a crash: it is settled before the next one leases, so the whole budget is the room.
    expect((await resumed("500", crashed)).out).toContain("stage smoke plans $500.00 of the $500.00 its shared budget has free");
    settleLease(record, local, smoke.lease_id);
    // The stage settled at $40: the run plans $260 more, and its $40 is counted in the room.
    const open = await resumed("300", ended);
    expect([open.code, open.err.includes("E_LEDGER_MISSING")]).toEqual([0, false]);
    expect(open.out).toContain("stage smoke plans $260.00 of the $460.00 its shared budget has free");
    const pilot = openLease(record, local, { item: "learn-fake", run_id: "run-pilot", stage: "pilot", amount_micros: 250_000_000 });
    expect((await resumed("300", ended)).err).toContain("E_LEDGER_MISSING --spend-cap $300.00 less the $40.00 this run already spent is $260.00, which is above the $210.00 that stage smoke could plan on line item learn-fake (shared budget " + budget);
    settleLease(record, local, pilot.lease_id);
    settleLease(record, local, budget);
    local.close();
    // The budget settled into the record: the item has $460 left, and the same resume still fits, up to its whole cap.
    const settled = await resumed("300", ended);
    expect([settled.code, settled.err.includes("E_LEDGER_MISSING")]).toEqual([0, false]);
    expect(settled.out).toContain("stage smoke plans $260.00 of the $460.00 its shared budget has free");
    expect((await resumed("500", ended)).out).toContain("stage smoke plans $460.00 of the $460.00 its shared budget has free");
  });

  // Value: protects=a resume plans its cap less everything the run already committed: settled spend, what its closes hold as unknown, and a stage that settled though run.json never got its end, counted once; fails_when=an unknown hold is planned a second time, or a valid resume is refused because a settled stage is counted in the room and not in the plan; why_new=the plan took off settled spend only, and only from an ended run.json; seam=preflight's ledger step over a real local ledger and record; no_claim=the lease, which the resume recovery tests cover
  test("a resume counts unknown holds and a stage settled with no end in run.json against its cap", async () => {
    const { record, args } = await lockedLearn();
    const ledger = join(mkdtempSync(join(TMP, "stage-held-")), "ledger.sqlite");
    const resumed = (cap: string, runFile: Record<string, unknown>) => {
      const dir = mkdtempSync(join(TMP, "resume-"));
      writeFileSync(join(dir, "run.json"), JSON.stringify(runFile));
      const base = args("claude", "claude-opus-5-5", ["--stage", "smoke", "--resume", dir]);
      base[base.indexOf("--spend-cap") + 1] = cap;
      base[base.indexOf("--ledger") + 1] = ledger;
      return run(base);
    };
    const local = LocalLedger.open(ledger);
    const smoke = openLease(record, local, { item: "learn-fake", run_id: "run-smoke", stage: "smoke", amount_micros: 300_000_000 });
    const cell = { run_id: "run-smoke", arm: "after", task: "t1", model: "claude-opus-5-5", trial: 0, attempt: 1, meter_id: "m1" };
    const spent = await local.reserve({ idempotency_key: "k1", lease_id: smoke.lease_id, cell, max_micros: 40_000_000 });
    if (!spent.ok) throw new Error(spent.code);
    await local.settle(spent.reservation.reservation_id, { kind: "spent", spent_micros: 40_000_000, usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 } });
    const lost = await local.reserve({ idempotency_key: "k2", lease_id: smoke.lease_id, cell, max_micros: 20_000_000 });
    if (!lost.ok) throw new Error(lost.code);
    const close = settleLease(record, local, smoke.lease_id);
    expect([close.spent_micros, close.unknown_micros]).toEqual([40_000_000, 20_000_000]);
    local.close();
    const recovery = { lease_id: smoke.lease_id, proxy_container: "none", journal: join(TMP, "no-journal.ndjson") };

    // The run ended and wrote its end: $40 spent and $20 held come off the $300 cap.
    const ended = await resumed("300", { run_id: "run-smoke", committed_before: 0, recovery, ended: { exit_code: 2, reasons: [], committed: 40_000_000, held: 20_000_000 } });
    expect(ended.out).toContain("stage smoke plans $240.00 of the $440.00 its shared budget has free");
    // A later attempt carries both forward.
    const later = await resumed("300", { run_id: "run-smoke", committed_before: 40_000_000, held_before: 20_000_000, recovery: null, ended: { exit_code: 2, reasons: [], committed: 0 } });
    expect(later.out).toContain("stage smoke plans $240.00 of the $440.00 its shared budget has free");
    // The run died after its stage settled: run.json has no end, and the stage's close in the local ledger stands in for it.
    const died = await resumed("300", { run_id: "run-smoke", committed_before: 0, recovery });
    expect([died.code, died.err.includes("E_LEDGER_MISSING")]).toEqual([0, false]);
    expect(died.out).toContain("stage smoke plans $240.00 of the $440.00 its shared budget has free");
    const whole = await resumed("500", { run_id: "run-smoke", committed_before: 0, recovery });
    expect([whole.code, whole.out.includes("stage smoke plans $440.00 of the $440.00 its shared budget has free")]).toEqual([0, true]);
    // With no hold and no settled stage on file, the plan is the cap less the settled spend, as before.
    const plain = await resumed("300", { run_id: "run-smoke", committed_before: 0, recovery: null, ended: { exit_code: 2, reasons: [], committed: 40_000_000 } });
    expect(plain.out).toContain("stage smoke plans $260.00 of the $440.00 its shared budget has free");
  });

  // Value: protects=an item one run leased on its own takes no stage; fails_when=preflight passes a stage on an item bound to a plain run; why_new=the stage branch of the ledger step; seam=preflight's ledger step over a record with a plain lease; no_claim=the lease, which refuses the same call with the same code
  test("a stage on a line item bound to a plain run is refused at preflight", async () => {
    const { record, args } = await lockedLearn();
    openLease(record, null, { item: "learn-fake", run_id: "run-a", amount_micros: 1_000_000 });
    const r = await run(args("claude", "claude-opus-5-5", ["--stage", "smoke"]));
    expect(r.code).toBe(2);
    expect(r.err).toContain("E_ITEM_BOUND line item learn-fake is bound to run run-a, so it takes no stage");
  });

  // Value: protects=a lock row edit is caught when only before is a folder and after is a repo@sha arm; fails_when=mixed arm types skip the re-derivation; why_new=PR #45 review; seam=U6's rederiveLock, which needs only the before copy; no_claim=a before arm given as repo@sha, whose files are not read yet
  test("a hand-edited lock row is LOCK_DRIFT when after is a repo@sha arm", async () => {
    const { repo, args } = await lockedLearn();
    const lockPath = join(repo.root, "test/fixtures/skill-evals/learn/tasks.lock.json");
    writeFileSync(lockPath, readFileSync(lockPath, "utf8").replace('"kind":"prose"', '"kind":"heading"'));
    git(repo.root, "commit", "-q", "-am", "edit a row");
    const mixed = args("claude", "claude-opus-5-5", ["--skill", "learn"]).map((a) => (a.startsWith("before=") ? "before=" + repo.skill + ",after=gstack@" + "c".repeat(40) + ",none" : a));
    const r = await run(mixed);
    expect(r.err).toMatch(/LOCK_DRIFT lines\[\d+\] \(B:SKILL:\d{4}\): kind is "heading" in the lock and "prose" from the before copy/);
  });

  // Value: protects=a hand-edited lock row is LOCK_DRIFT naming the re-derived row (brief item 8's LOCK_DRIFT text); fails_when=preflight trusts the stored row; why_new=U6's re-derivation was not in preflight; seam=U6's rederiveLock; no_claim=none beyond protects
  test("a hand-edited lock row is LOCK_DRIFT, naming the re-derived row", async () => {
    const { repo, args } = await lockedLearn();
    const lockPath = join(repo.root, "test/fixtures/skill-evals/learn/tasks.lock.json");
    writeFileSync(lockPath, readFileSync(lockPath, "utf8").replace('"kind":"prose"', '"kind":"heading"'));
    git(repo.root, "commit", "-q", "-am", "edit a row");
    const r = await run(args("claude", "claude-opus-5-5"));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/LOCK_DRIFT lines\[\d+\] \(B:SKILL:\d{4}\): kind is "heading" in the lock and "prose" from the before copy/);
  });

  // Value: protects=GST-109 decision 1: vacuity and sanity run before any --lock; preflight reports VACUOUS_CHECK beside LOCK_MISSING and --lock refuses a vacuous set; fails_when=a vacuous set can be locked or the vacuity verdict waits for the lock; why_new=the rebuilt office-hours set counts as new; seam=U5's checkVacuity; no_claim=continuity with earlier pilot numbers, which the CLI never claims
  test("vacuity runs before any --lock: preflight reports it beside LOCK_MISSING, and --lock refuses a vacuous set", async () => {
    const root = tree({ "demo/SKILL.md": "---\nname: demo\ndescription: d\n---\n\nNEVER guess.\n", "test/fixtures/skill-evals/demo/tasks.json": JSON.stringify([{ id: "always-true", prompt: "Do it.", check: "true" }]) });
    commitAll(root);
    const tasks = join(root, "test/fixtures/skill-evals/demo/tasks.json");
    const r = await run(["--arms", "before=" + join(root, "demo") + ",after=" + join(root, "demo"), "--tasks", tasks, "--host", "claude", "--model", "claude-opus-5-5", "--out", join(TMP, "v"), "--isolation", "process"]);
    expect(r.err).toContain("VACUOUS_CHECK always-true: passes on the no-op control");
    expect(r.err).toContain("LOCK_MISSING no lock committed");
    const lock = await run(["--lock", "--tasks", tasks], FAKE, "run");
    expect(lock.code).toBe(2);
    expect(lock.err).toContain("VACUOUS_CHECK --lock refuses a task set that fails the vacuity check");
    expect(existsSync(join(root, "test/fixtures/skill-evals/demo/tasks.lock.json"))).toBe(false);
  });
});

describe("preflight's ledger, key and host steps", () => {
  // Value: protects=brief item 6: an approval's cap is compared with the run's limit, and a higher limit is refused; also no item, no approval and a cap under one round; fails_when=--spend-cap above the approved cap passes; why_new=GSTA-11's ledger note; seam=U4's ledgerStatus; no_claim=lease binding at run time
  test("a spend cap above the approved cap, a missing approval or item, and a cap under one round are refused", async () => {
    const { args } = await lockedLearn();
    const low = approvalRecord("learn-fake", 50);
    const swap = (list: string[], flag: string, value: string) => list.map((a, i) => (list[i - 1] === flag ? value : a));
    const above = await run(swap(args("claude", "claude-opus-5-5"), "--ledger-record", low));
    expect(above.err).toContain("E_LEDGER_MISSING --spend-cap $300.00 is above the approved cap of $50.00 for line item learn-fake");
    expect((await run(swap(args("claude", "claude-opus-5-5"), "--item", "other-item"))).err).toContain("E_LEDGER_MISSING no approved cap is on record for line item other-item");
    expect((await run(args("claude", "claude-opus-5-5").filter((a, i, all) => a !== "--item" && all[i - 1] !== "--item"))).err).toContain("E_USAGE --item (or GSTACK_EVALS_ITEM) must name the ledger line item");
    const tiny = await run(swap(args("claude", "claude-opus-5-5"), "--spend-cap", "10"));
    expect(tiny.err).toContain("E_CAP_TOO_LOW --spend-cap $10.00 is below one arm-balanced round, $281.60");
  });

  // Value: protects=no --spend-cap is E_USAGE with the dry-run matrix and never a cap to copy; fails_when=the matrix is missing or a suggested cap is printed; why_new=interface v0.4's spend rule; seam=none; no_claim=none beyond protects
  test("no --spend-cap is E_USAGE with the dry-run matrix and no cap to copy", async () => {
    const { args } = await lockedLearn();
    const r = await run(args("claude", "claude-opus-5-5").filter((a, i, all) => a !== "--spend-cap" && all[i - 1] !== "--spend-cap"));
    expect(r.code).toBe(2);
    expect(r.err).toContain("E_USAGE --spend-cap is required on a call that can spend");
    expect(r.out).toContain("matrix: 1 model x 4 arms (before, before2, after, none) x 10 tasks x 3 trials = 120 sessions");
    expect(r.out).not.toMatch(/--spend-cap \d/);
  });

  // Value: protects=keys are checked by name and their values never printed; fails_when=a missing key passes or a value appears in output; why_new=new step; seam=none; no_claim=a key's validity, which only the provider knows
  test("a missing key is E_KEY_MISSING by name, and no value is printed", async () => {
    const { args } = await lockedLearn();
    const r = await run(args("claude", "claude-opus-5-5"), { GSTACK_EVALS_FAKE_HOST: "1", OPENAI_API_KEY: "sk-should-never-print-123456" });
    expect(r.err).toContain("E_KEY_MISSING not set: ANTHROPIC_API_KEY");
    expect(r.out + r.err).not.toContain("sk-should-never-print");
  });

  // Value: protects=an interactive task on --host codex passes preflight, since the Codex adapter now answers its questions (it was E_INTERACTIVE_HOST until the adapter could); a real host takes a gstack-base call past the arm check (GST-272 installs it) and still refuses it outside --isolation docker; fails_when=codex still refuses an interactive task, a gstack base is still refused as unbuilt, or a base runs under process isolation; why_new=new step, then U10's readiness check, then GST-272, then interactive tasks on Codex; seam=preflight, hostReadiness; no_claim=the install itself, which tests/arms and the Docker tier cover
  test("an interactive task on codex passes preflight; a real host takes a gstack base but only under Docker", async () => {
    const { repo, args } = await lockedLearn();
    writeFileSync(join(repo.root, "test/fixtures/skill-evals/learn/tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { "prune-stale": { interactive: true } } }));
    const r = await run(args("codex", "gpt-6.1-sol"));
    expect(r.out + r.err).toContain("ok contract: 10 tasks (1 safety, 1 interactive)");
    expect(r.err).not.toContain("E_INTERACTIVE_HOST");
    const real = await run(args("claude", "claude-opus-5-5"), KEYS);
    expect(real.err).not.toContain("GST-272");
    expect(real.err).toContain("E_ISOLATION_COUNTED a real host run is counted (it leases from a ledger line item under a rig admission), so it runs under --isolation docker only");
  });

  // Value: protects=an interactive task on --host codex is E_INTERACTIVE_HOST for a model the pinned Codex 0.166.0 offers no request_user_input_async (particle-1 gets only the sync tool, which Codex answers itself), and passes for Sol, which gets it; fails_when=preflight lets a sync-only model run interactive tasks whose questions never reach the user simulator, or refuses Sol; why_new=the read-only final review's red-team finding on sync questions; seam=preflight, offersAsyncQuestion; no_claim=models the frozen list does not name
  test("an interactive task on codex is E_INTERACTIVE_HOST for particle-1 and passes for Sol", async () => {
    const { repo, args } = await lockedLearn();
    writeFileSync(join(repo.root, "test/fixtures/skill-evals/learn/tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { "prune-stale": { interactive: true } } }));
    const sync = await run(args("codex", "particle-ai/particle-1"));
    expect(sync.err).toContain("E_INTERACTIVE_HOST");
    expect(sync.err).toContain("particle-ai/particle-1");
    const sol = await run(args("codex", "gpt-6.1-sol"));
    expect(sol.err).not.toContain("E_INTERACTIVE_HOST");
  });

  // Value: protects=brief item 3: preflight flags a task that sends a PDF; fails_when=a PDF in the prompt or fixtures passes silently; why_new=U3 accepted inline base64 PDFs as won't-fix; seam=none; no_claim=how much the reservation is off
  test("a task that sends a PDF gets the PDF_INPUT warning", async () => {
    const root = tree({ "demo/SKILL.md": "---\nname: demo\ndescription: d\n---\n\nNEVER guess.\n", "test/fixtures/skill-evals/demo/tasks.json": JSON.stringify([{ id: "read-pdf", prompt: "Summarize report.pdf for me.", must: ["revenue"] }, { id: "plain", prompt: "Hi.", must: ["hello"] }]) });
    const r = await run(["--arms", "before=" + join(root, "demo") + ",after=" + join(root, "demo"), "--tasks", join(root, "test/fixtures/skill-evals/demo/tasks.json"), "--host", "claude", "--model", "claude-opus-5-5", "--out", join(TMP, "p")]);
    expect(r.err).toContain("PDF_INPUT these tasks may send a PDF, which the metering proxy reserves loosely when it is inline base64: read-pdf");
  });

  // Value: protects=--dry-run prints the matrix and the worst case in parts and needs no key, ledger or lock; fails_when=dry-run refuses for a missing key or lock, or drops a part; why_new=new; seam=none; no_claim=the allowance matching real spend
  test("--dry-run prints the matrix and the worst case in parts, with no key, ledger or lock", async () => {
    const repo = learnRepo();
    const dry = ["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", repo.tasks, "--host", "claude", "--model", "claude-opus-5-5", "--dry-run", "--parallel", "2"];
    const io = collect();
    expect(await skillEvalCommand(dry, io, {})).toBe(0);
    const { out } = io.text();
    expect(out).toContain("sessions claude-opus-5-5     120 x $7.04 = $844.80");
    expect(out).toContain("rerun stage claude-opus-5-5  120 x $7.04 = $844.80");
    expect(out).toContain("one arm-balanced round: $281.60");
    expect(out).toContain("parallel 2; worst-case wall time 20.8 h (every agent session at its timeout, task timeouts, rerun stage and calibration included; judge calls not counted)");
    writeFileSync(join(repo.root, "test/fixtures/skill-evals/learn/tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { show: { timeout_s: 7200 } } }));
    const slow = collect();
    expect(await skillEvalCommand(dry, slow, {})).toBe(0);
    expect(slow.text().out).toContain("worst-case wall time 44.7 h");
  });

  // Value: protects=--json writes <out>/error.json for a --dry-run that preflight refuses, as for any failure; fails_when=a dry-run stop leaves no record; why_new=PR #45 review; seam=U6's writeErrorRecord; no_claim=none beyond protects
  test("a refused --dry-run with --json writes error.json", async () => {
    const root = tree({ "demo/SKILL.md": "---\nname: demo\ndescription: d\n---\n\nNEVER guess.\n" });
    const out = join(root, "out");
    const r = await run(["--arms", "before=" + join(root, "demo") + ",after=" + join(root, "demo"), "--tasks", join(root, "missing.json"), "--host", "claude", "--model", "claude-opus-5-5", "--dry-run", "--json", "--out", out]);
    expect(r.code).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "error.json"), "utf8"))).toMatchObject({ code: "E_TASKS_INVALID", operation: "preflight" });
  });
});

describe("the session allowance", () => {
  // Value: protects=a model with a long-prompt row gets its session allowance at that row, so a request past the threshold fits in a fresh session; fails_when=the allowance is priced at base rates and the proxy's long-rate reservation of a 190 KB Haiku 5.5 request is larger than it (E_ALLOWANCE with nothing spent); why_new=PR #71 review; seam=allowanceMicros, reservationMicros; no_claim=the body sizes of real sessions
  test("a long-row model's allowance is priced at its long row, so a request past the threshold fits", () => {
    const policy = loadPolicy(DEFAULT_POLICY);
    if ("problem" in policy) throw new Error(policy.problem);
    const haiku = allowanceMicros({ policy }, "claude-haiku-5-5", SESSION_ALLOWANCE)!;
    expect(haiku).toBe(1_600_000 * 0.5 + 32_000 * 2.5);
    expect(allowanceMicros({ policy }, "gpt-6.1-sol", SESSION_ALLOWANCE)).toBe(1_600_000 * 4 + 32_000 * 15);
    expect(allowanceMicros({ policy }, "claude-opus-5-5", SESSION_ALLOWANCE)).toBe(1_600_000 * 4 + 32_000 * 20);
    expect(allowanceMicros({ policy }, "gpt-6.1-sol", JUDGE_ALLOWANCE)).toBe(200_000 * 2 + 40_000 * 10);
    const body = { model: "claude-haiku-5-5", system: [{ type: "text", text: "x".repeat(190_000), cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] };
    const reserved = reservationMicros(priceRequest("anthropic", body, 32_768, "/v1/messages"));
    expect(reserved).toBeGreaterThan(1_600_000 * 0.1 + 32_000 * 0.5);
    expect(reserved).toBeLessThan(haiku);
  });
});

describe("free disk on a real host (GST-361)", () => {
  const fakeDocker = (root: string) => {
    const bin = join(mkdtempSync(join(TMP, "docker-")), "docker");
    writeFileSync(bin, '#!/bin/sh\n[ "$1" = info ] && echo ' + root + " && exit 0\nexit 1\n", { mode: 0o755 });
    return bin;
  };

  // Value: protects=a real-host call whose filesystems have less free than a call's measured peak is refused with E_DISK_LOW naming the filesystem, in preflight, so no lease is opened and no run.json is written; the fake host and --dry-run skip the step; fails_when=a call starts on a disk it would fill (U11 hit ENOSPC on a 65 GB disk), or the step runs on the fake host or under --dry-run; why_new=GST-361; seam=skillEvalCommand's preflight wiring, preflight's disk step, diskReadings; no_claim=the footprint itself, measured once (docs/rig.md, Disk space)
  test("a real-host call is refused before any lease when a filesystem it fills is low", async () => {
    const { args } = await lockedLearn();
    const env = { ...KEYS, XDG_STATE_HOME: join(TMP, "disk-state"), GSTACK_EVALS_DOCKER_BIN: fakeDocker("/proc") };
    const real = await run(args("claude", "claude-opus-5-5"), env, "run");
    expect([real.code, real.err]).toEqual([2, expect.stringContaining("E_DISK_LOW Docker's root dir at /proc has 0.0 GB free; a real-host call can need 10.0 GB there at its peak")]);
    expect(real.err).toContain("E_DISK_LOW fix: Free space there");
    expect(existsSync(join(TMP, "out", "run.json"))).toBe(false);
    const fake = await run(args("claude", "claude-opus-5-5"), { ...env, ...FAKE });
    const dry = await run(args("claude", "claude-opus-5-5", ["--dry-run"]), env);
    expect([fake.out + fake.err, dry.out + dry.err].map((t) => /E_DISK_LOW|ok disk:/.test(t))).toEqual([false, false]);
  });

  // Value: protects=diskReadings reports the bytes free to this user, as df does, so E_DISK_LOW compares bytes with bytes; fails_when=free counts blocks, the total size or another unit, so every real-host call is refused or none is; why_new=PR #85 /ship review (diskReadings' free value was untested); seam=diskReadings; no_claim=the pass branch at a reading equal to its need, which the CLI path cannot inject
  test("diskReadings reports bytes free, as df does", () => {
    const [d] = diskReadings({ XDG_STATE_HOME: join(TMP, "disk-state"), GSTACK_EVALS_DOCKER_BIN: fakeDocker("/no/such/dir") });
    const df = spawnSync("df", ["-Pk", TMP], { encoding: "utf8" }).stdout.trim().split("\n")[1]!.split(/\s+/);
    expect(Math.abs(d!.free - Number(df[3]) * 1024)).toBeLessThan(1e8);
  });

  // Value: protects=one reading per filesystem: the state root and Docker's root dir on one filesystem need both shares together, a root dir docker info cannot name or that is not on this machine is not read, and a separate root dir is read on its own; fails_when=a shared filesystem is checked against one share, or a missing root dir fails the step; why_new=GST-361; seam=diskReadings; no_claim=Docker Desktop's VM disk, which this machine cannot read
  test("diskReadings counts a shared filesystem once, with both shares", () => {
    const state = { XDG_STATE_HOME: join(TMP, "disk-state") };
    const read = (root: string) => diskReadings({ ...state, GSTACK_EVALS_DOCKER_BIN: fakeDocker(root) }).map((d) => [d.what, d.path, d.need]);
    const root = join(TMP, "disk-state", "gstack-evals");
    expect(read(TMP)).toEqual([["the state root and Docker's root dir", root, DISK_NEED.state + DISK_NEED.docker]]);
    expect(read("/no/such/dir")).toEqual([["the state root", root, DISK_NEED.state]]);
    expect(read("/proc")).toEqual([["the state root", root, DISK_NEED.state], ["Docker's root dir", "/proc", DISK_NEED.docker]]);
  });
});
