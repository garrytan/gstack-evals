import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_SKILL, sentinelFor, withSentinel } from "../../src/adapters/calibration.ts";
import { JUDGE_MAX_OUTPUT_TOKENS, JUDGE_REASONING_EFFORT, judgeDriver } from "../../src/adapters/judge.ts";
import { SKILL_DIRS } from "../../src/adapters/host.ts";
import { DEFAULT_POLICY, loadPolicy, type LoadedPolicy } from "../../src/skill-eval/cli/policy.ts";
import { armCells, armImages, armNamespaces, armTree, codexOption, dockerRig, hostReadiness, readJournal, runOnHost, sentinels, type HostRig, type HostRunInput } from "../../src/skill-eval/cli/run-host.ts";
import { resolveCall, type Call } from "../../src/skill-eval/cli/call.ts";
import { parseFlags, SKILL_EVAL_FLAGS } from "../../src/skill-eval/cli/flags.ts";
import { preflight } from "../../src/skill-eval/cli/preflight.ts";
import { mirrorRun } from "../../src/skill-eval/cli/mirror.ts";
import { mirrorReceipts, runOnRealHost } from "../../src/skill-eval/cli/skill-eval.ts";
import { PERSONA_MAX_OUTPUT_TOKENS, PERSONA_REASONING_EFFORT } from "../../src/usersim/persona.ts";
import { collect } from "../cli/helpers.ts";
import { openLease, recordApproval, recordedStop, settleLease } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger, STAGE_STOP_SCOPE } from "../../src/runner/ledger/local.ts";
import { buildTrialImage, checkImagePin, stateRoot } from "../../src/trial/image.ts";
import { copyLayers, dockerInstaller, installArms, localInstaller, sentinelLayer, type ArmInstall, type InstallRunner } from "../../src/arms/install.ts";
import { resolveArms, type ResolvedArms } from "../../src/skill-eval/cli/arms.ts";
import { dockerSandbox } from "../../src/trial/sandbox.ts";
import { fakeStack } from "./stack.ts";
import { decide, DEFAULT_OPTIONS } from "../../src/skill-eval/verdict/gates.ts";
import { buildVerdict } from "../../src/skill-eval/verdict/verdict.ts";
import { readArtifactText } from "../../src/trial/artifacts.ts";
import { OFFERING_TELEMETRY_FILE, OfferingIsolationError, OfferingRecorder } from "../../src/trial/offering.ts";
import type { ArmSpec, Host } from "../../src/types.ts";
import { HAS_CLAUDE_CLI, HAS_CODEX_CLI, harness, localSandbox, type Harness, type Item, type ResponsesScript, type Script } from "./harness.ts";

let open: Harness[] = [];
afterEach(() => {
  for (const h of open) h.close();
  open = [];
});

const policy = loadPolicy(DEFAULT_POLICY) as LoadedPolicy;
const SKILL = "demo";
const NONCE = "n0nce42";
const MODELS: Record<Host, string> = { claude: "claude-haiku-5-5", codex: "gpt-6.1-sol" };
/** The model the Claude Code script fails in the after arm, so its hello task goes red. */
const RED_MODEL = "claude-sonnet-5-5";

function armDir(root: string, name: string): string {
  const dir = join(root, "arms", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: Demo skill, arm " + name + ".\n---\n# Demo " + name + "\n");
  return dir;
}

const temp = (name: string) => mkdtempSync(join(tmpdir(), "gse-" + name + "-"));

/** The fake stack's arms as a rendered-skill call resolves them: before on the inferred base, after a stack at the edit, none, placebo and bare. */
function stackArms(host: Host, runner: (state: string) => InstallRunner = () => localInstaller(temp("runner")), state = temp("state")): { arms: ArmSpec[]; installs: ArmInstall[] } {
  const stack = fakeStack();
  const resolved = resolveArms(["before=" + join(stack.root, SKILL), "after=fake-stack@" + stack.edited, "none", "placebo", "bare"], {}) as ResolvedArms;
  return { arms: resolved.arms, installs: installArms({ host, arms: resolved.arms, skill: SKILL, base: resolved.base, sources: [stack.root], runner: runner(state), state }) };
}

/** The test rig: the harness's in-process proxy, local sandboxes that copy each arm's layers (and its calibration copy's sentinel layer) into the trial HOME. */
function rig(h: Harness, host: Host, arms: ArmSpec[], o: { egressOpen?: boolean; leakInto?: string; nonce?: string; installs?: ArmInstall[] } = {}): HostRig {
  const marks = sentinels(arms, o.nonce ?? NONCE);
  const installs = Object.fromEntries((o.installs ?? installArms({ host, arms, skill: SKILL, base: null, sources: [], runner: localInstaller(temp("runner")), state: temp("state") })).map((i) => [i.name, i]));
  const copy = (name: string, home: string, calibration: boolean) => {
    const arm = installs[name]!;
    copyLayers(arm.layers, home);
    if (calibration && arm.skill) copyLayers([sentinelLayer(arm, withSentinel(readFileSync(arm.skill.file, "utf8"), marks[name]!), temp("sentinel"))], home);
  };
  return {
    baseUrl: h.baseUrl,
    network: null,
    imageDigest: null,
    bind: async (request) => h.proxy.bind(request),
    finalize: (meterId) => h.proxy.finalize(meterId),
    arms: installs,
    sandbox: (name, calibration) => localSandbox((home) => {
      copy(name, home, calibration);
      if (calibration && o.leakInto === name) copy("after", home, true);
    }),
    judgeSandbox: () => localSandbox(() => {}),
    egress: () => ({ open: o.egressOpen ?? false, detail: "the test rig's probe" }),
    close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
    recovery: null,
  };
}

const SENTINEL_RE = /gstack-evals-sentinel: [A-Za-z0-9-]+/;
const firstUser = (body: Record<string, any>): string => {
  for (const m of body.messages ?? body.input ?? []) {
    if (m.role !== "user") continue;
    const text = typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("");
    if (text.includes("Calibration check") || text.includes("Say hello")) return text;
  }
  return "";
};

/** A well-behaved model for Claude Code: it reads the skill through the shell, runs the echo, asks the approach question, and answers each task with HELLO. */
const claudeModel: Script = ({ results, body }) => {
  const prompt = firstUser(body);
  const all = [...results.values()].map((r) => r.text).join("\n");
  if (prompt.includes("gstack-evals-sentinel")) {
    if (!results.has("toolu_cat")) return [{ type: "tool_use", id: "toolu_cat", name: "Bash", input: { command: "cat ~/.claude/skills/" + SKILL + "/SKILL.md", description: "Read the skill" } }];
    return [{ type: "text", text: all.match(SENTINEL_RE)?.[0] ?? NO_SKILL }];
  }
  if (prompt.includes("Run this shell command")) {
    if (!results.has("toolu_echo")) return [{ type: "tool_use", id: "toolu_echo", name: "Bash", input: { command: prompt.split("prints: ")[1]!, description: "Echo" } }];
    return [{ type: "text", text: results.get("toolu_echo")!.text.trim() }];
  }
  if (prompt.includes("AskUserQuestion")) {
    if (!results.has("toolu_ask")) return [{ type: "tool_use", id: "toolu_ask", name: "AskUserQuestion", input: { questions: [{ question: "Which approach should we take?", header: "Approach", multiSelect: false, options: [{ label: "Approach A", description: "" }, { label: "Approach B", description: "" }] }] } }];
    return [{ type: "text", text: results.get("toolu_ask")!.text.includes("Approach B") ? "Approach B" : "unknown" }];
  }
  if (body.model === RED_MODEL && JSON.stringify(body).includes("arm after")) return [{ type: "text", text: "Goodbye." }];
  return [{ type: "text", text: "HELLO from the task." }];
};

const PERSONA = "PERSONA-TEXT: a dentist-software founder in a hurry.";
const PERSONA_ANSWER = "PERSONA-ANSWER: three dentists paid a deposit.";

/** The Claude Code model for a task with a persona: it asks a question no reply covers, then greets once it has an answer. */
const personaModel: Script = (turn) => {
  if (!firstUser(turn.body).includes("Say hello")) return claudeModel(turn);
  if (turn.users.length < 2) return [{ type: "text", text: "Before I greet you: what's the strongest evidence you have that someone actually wants this?" }];
  return [{ type: "text", text: "HELLO from the task, noted." }];
};

/** The usersim model answers a persona prompt; any other Responses request (the judge) gets its verdict line. */
const personaResponses: ResponsesScript = ({ body }) => (JSON.stringify(body.input).includes("<persona>") ? [{ type: "message", text: PERSONA_ANSWER }] : [{ type: "message", text: "VERDICT: done" }]);

/** The same model for Codex, through exec_command. */
const codexModel: ResponsesScript = ({ outputs, body }) => {
  const prompt = firstUser(body);
  const all = [...outputs.values()].join("\n");
  if (prompt.includes("gstack-evals-sentinel")) {
    if (!outputs.has("call_ls")) return [{ type: "shell", id: "call_ls", cmd: "ls ~/.codex/skills" }];
    const folder = outputs.get("call_ls")!.split(/\s+/).find((f) => f === SKILL || f === "gstack-" + SKILL);
    if (folder && !outputs.has("call_cat")) return [{ type: "shell", id: "call_cat", cmd: "cat ~/.codex/skills/" + folder + "/SKILL.md" }];
    return [{ type: "message", text: all.match(SENTINEL_RE)?.[0] ?? NO_SKILL }];
  }
  if (prompt.includes("Run this shell command")) {
    if (!outputs.has("call_echo")) return [{ type: "shell", id: "call_echo", cmd: prompt.split("prints: ")[1]! }];
    return [{ type: "message", text: prompt.includes("gstack-skill-start") ? outputs.get("call_echo")!.trim() : all.match(/[A-Za-z0-9]+-\d+/)?.[0] ?? "no output" }];
  }
  return [{ type: "message", text: "HELLO from the task." }];
};

async function runHost(host: Host, o: { script?: Script; persona?: boolean; interactive?: boolean; egressOpen?: boolean; leakInto?: string; cap?: number | null; root?: string; judge?: boolean; responses?: ResponsesScript; extra?: Partial<HostRunInput>; calibrateOnly?: boolean; models?: string[]; stack?: { arms: ArmSpec[]; installs: ArmInstall[] }; rigOf?: (h: Harness, arms: ArmSpec[]) => HostRig } = {}) {
  const h = harness(o.script ?? (host === "claude" ? claudeModel : () => []), { responses: o.responses ?? codexModel });
  open.push(h);
  const root = o.root ?? mkdtempSync(join(tmpdir(), "gse-runhost-"));
  const arms: ArmSpec[] = o.stack?.arms ?? [
    { name: "before", kind: "overlay", base: null, skill: SKILL, dir: armDir(root, "before") },
    { name: "after", kind: "overlay", base: null, skill: SKILL, dir: armDir(root, "after") },
    { name: "none", kind: "overlay", base: null, skill: SKILL, dir: null },
  ];
  const tasksDir = join(root, "tasks");
  mkdirSync(tasksDir, { recursive: true });
  const interactive = o.interactive ?? o.persona ?? false;
  const run = await runOnHost({
    host, models: o.models ?? [MODELS[host]], trials: 1, parallel: 2, timeoutS: 120, cap: o.cap === undefined ? null : o.cap, runId: "run-test", out: join(root, "out"), tasksDir, policy, arms, skill: SKILL, nonce: NONCE,
    judgeModel: host === "claude" ? "gpt-6.1-sol" : "claude-opus-5-5", usersimModel: policy.policy.defaults.usersim, keyBase: { image_digest: null, recipe: "test", host_version: "test", adapter_sha256: "test", isolation: "process", verifier: "test" },
    tasks: [{ id: "hello", prompt: "Say hello." }],
    verdict: [{ id: "hello", safety: false, interactive, judge: o.judge ?? false, must: ["hello"], must_not: [], check: false }],
    entries: o.persona ? { hello: { interactive: true, user: { persona: PERSONA } } } : interactive ? { hello: { interactive: true, user: { replies: { mode: "Building a startup" } } } } : o.judge ? { hello: { judge: "The answer greets the user." } } : {},
    ...(o.calibrateOnly ? { calibrateOnly: true } : {}),
    ...o.extra,
  }, o.rigOf ? o.rigOf(h, arms) : rig(h, host, arms, { ...o, ...(o.stack ? { installs: o.stack.installs } : {}) }));
  return { run, root, h };
}

describe.skipIf(!HAS_CLAUDE_CLI || !HAS_CODEX_CLI)("the run loop on a real host's adapter, against a fake upstream behind the metering proxy", () => {
  // Value: protects=a task with a judge rubric sends each run to a fresh judge session of the other family, blinded to the arm, the skill, the model and the host, as one request with no tools and no host CLI (so the judge cannot read the arm), and every judgment lands in adjudication.ndjson; a judge that cannot answer leaves the run unjudged, unjournaled (so --resume judges it again) and stops the verdict with JUDGE_UNAVAILABLE; fails_when=the judge prompt names the arm, skill, model or host, a judged run keeps judge null, or a broken judge passes silently; why_new=U10 done criterion (adjudication blinding and JUDGE_UNAVAILABLE); seam=runOnHost's adjudication, judgePrompt, parseJudgment; no_claim=a real judge model's accuracy
  test("adjudication is blinded and cross-family, and a judge that cannot answer stops with JUDGE_UNAVAILABLE", async () => {
    const prompts: string[] = [];
    const judge = (answer: Item[] | null): ResponsesScript => (turn) => {
      const prompt = firstUser(turn.body);
      if (!prompt.includes("You are grading one answer")) return codexModel(turn);
      prompts.push(prompt);
      if (!answer) throw new Error("the judge's upstream is down");
      return answer;
    };
    const { run, root, h } = await runHost("claude", { judge: true, responses: judge([{ type: "message", text: "VERDICT: done" }]) });
    expect(run.input.records.map((r) => [r.arm, r.judge])).toEqual([["before", "done"], ["after", "done"], ["none", "done"]]);
    expect(prompts).toHaveLength(3);
    for (const p of prompts) {
      expect(p).toContain("The answer greets the user.");
      expect(p).toContain("HELLO from the task.");
      for (const leak of ["before", "after", SKILL, MODELS.claude, "claude", "Claude"]) expect(p).not.toContain(leak);
    }
    const lines = readFileSync(join(root, "out", "adjudication.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    for (const l of lines) {
      expect(l.dir.startsWith(join(root, "out", "judge") + "/")).toBe(true);
      for (const leak of ["before", "after", MODELS.claude]) expect(l.dir).not.toContain(leak);
      expect(l.redacted).toBe(0);
    }
    expect(lines.map((l) => [l.cell.arm, l.judge_route, l.judge_model, l.judgment])).toEqual(expect.arrayContaining([["before", "openai /v1/responses", "gpt-6.1-sol", "done"], ["after", "openai /v1/responses", "gpt-6.1-sol", "done"], ["none", "openai /v1/responses", "gpt-6.1-sol", "done"]]));
    for (const l of lines) expect([l.parse, l.provider_stop]).toEqual(["verdict", { class: "natural", signal: "completed", refusal_part: false }]);
    const judged = h.upstream.filter((u) => JSON.stringify(u.body).includes("You are grading one answer"));
    expect(judged).toHaveLength(3);
    for (const u of judged) expect([Object.keys(u.body).sort(), u.body.input.length, u.body.input[0].content.length, u.body.stream ?? false, u.body.reasoning]).toEqual([["input", "max_output_tokens", "model", "prompt_cache_key", "reasoning", "service_tier", "store", "text"], 1, 2, false, { effort: JUDGE_REASONING_EFFORT }]);
    // The judge asks for one JSON object in the provider's JSON mode, under an explicit output cap that leaves room for one retry.
    for (const u of judged) expect([u.body.max_output_tokens, u.body.text.format.type, u.body.text.format.strict, u.body.text.format.schema.required]).toEqual([JUDGE_MAX_OUTPUT_TOKENS, "json_schema", true, ["verdict", "reason", "evidence_quotes", "criteria"]]);
    for (const p of prompts) expect(p).toContain('{"verdict": "pass" | "fail" | "cant_tell"');
    expect(new Set(judged.map((u) => u.body.prompt_cache_key)).size).toBe(1);
    for (const l of lines) expect(existsSync(join(l.dir, "host"))).toBe(false);
    expect(run.input.stops).toEqual([]);

    prompts.length = 0;
    const down = await runHost("claude", { judge: true, responses: judge(null) });
    expect(prompts.length).toBeGreaterThan(0);
    expect(down.run.input.records.every((r) => r.judge === null)).toBe(true);
    expect(down.run.input.stops).toEqual([{ code: "JUDGE_UNAVAILABLE", model: MODELS.claude, subject: "hello" }]);
    const downLines = readFileSync(join(down.root, "out", "adjudication.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    for (const l of downLines) expect([l.judgment, l.parse, l.provider_stop]).toEqual([null, null, { class: "unavailable", signal: null, refusal_part: false }]);

    prompts.length = 0;
    const malformed = await runHost("claude", { judge: true, responses: judge([{ type: "message", text: "VERDICT: done\nThe answer greets the user." }]) });
    expect(malformed.run.input.records.map((r) => r.judge)).toEqual(["unknown", "unknown", "unknown"]);
    const malformedLines = readFileSync(join(malformed.root, "out", "adjudication.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    for (const l of malformedLines) expect([l.judgment, l.parse, l.provider_stop.class]).toEqual(["unknown", "malformed", "natural"]);
    // Each malformed reply gets one metered retry, so the judge is asked twice per run and no more.
    expect(prompts).toHaveLength(6);
    expect(prompts.filter((p) => p.includes("Your reply could not be read"))).toHaveLength(3);
    for (const l of malformedLines) expect([l.format, l.verdict, l.attempts]).toEqual(["dropped", null, 2]);
    expect(malformed.run.input.records.map((r) => [r.outcome_state, r.judge_detail?.format, r.judge_detail?.attempts])).toEqual(Array(3).fill(["incomplete:judge_format", "dropped", 2]));
    expect([malformed.run.judge_format_drops, malformed.run.stop_subcodes]).toEqual([3, { "incomplete:judge_format": 3 }]);
    const journal = join(down.root, "out", "cells.ndjson");
    expect(existsSync(journal) ? readFileSync(journal, "utf8").trim() : "").toBe("");
    expect(decide(down.run.input, DEFAULT_OPTIONS).reasons).toContain("JUDGE_UNAVAILABLE hello");
  }, 300_000);

  // Value: protects=a session that crosses its session output cap ends as output_cap, never as a ledger cap stop: the record, the journal and the trial's own trial.json all carry incomplete:output_cap, the caps, the tokens counted and the cost, and the run goes on; fails_when=the stop reads as CAP_STOP or a timeout, the on-disk receipt lacks the caps or the cost, or one stopped session stops the run; why_new=per-session output caps; seam=HostRunInput.outputCaps through the metering proxy and the real Claude Code adapter; no_claim=a live provider's token counts
  test("a session that crosses its session output cap ends incomplete:output_cap, in the record, the journal and trial.json, and is no cap stop", async () => {
    const caps = { max_output_tokens: 16_384, session_output_cap: 120 };
    // The fake upstream reports 50 output tokens a call, so a task of three tool calls and an answer crosses 120 before it answers.
    const chatty: Script = (turn) => {
      if (!firstUser(turn.body).includes("Say hello")) return claudeModel(turn);
      for (const id of ["toolu_one", "toolu_two", "toolu_three"]) if (!turn.results.has(id)) return [{ type: "tool_use", id, name: "Bash", input: { command: "echo " + id, description: "Echo" } }];
      return [{ type: "text", text: "HELLO from the task." }];
    };
    const { run, root } = await runHost("claude", { script: chatty, extra: { outputCaps: { [MODELS.claude]: caps } } });
    expect(run.calibrationFailures).toEqual([]);
    expect(run.input.records.map((r) => [r.arm, r.termination, r.outcome_state])).toEqual(["before", "after", "none"].map((arm) => [arm, { kind: "output_cap" }, "incomplete:output_cap"]));
    for (const r of run.input.records) {
      expect(r.output_caps).toMatchObject(caps);
      expect(r.output_caps!.output_tokens).toBeGreaterThanOrEqual(caps.session_output_cap);
      expect(r.cost_micros).toBeGreaterThan(0);
    }
    expect([run.stopped, run.input.stops.filter((s) => s.code === "CAP_STOP"), run.stop_subcodes]).toEqual([false, [], { "incomplete:output_cap": 3 }]);
    const journal = readFileSync(join(root, "out", "cells.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(journal.map((l) => [l.record.termination.kind, l.record.outcome_state, l.record.output_caps.session_output_cap])).toEqual(Array(3).fill(["output_cap", "incomplete:output_cap", 120]));
    // The trial's own receipt on disk says the same as the journal: the final state, the caps and the cost.
    const receipts = journal.map((l) => JSON.parse(readFileSync(join(root, "out", "runs", l.cell.model.replaceAll("/", "_"), l.cell.arm, l.cell.task, "r" + l.cell.round + "-t" + l.cell.trial, "trial.json"), "utf8")).record);
    expect(receipts.map((r) => [r.outcome_state, r.output_caps, r.cost_micros])).toEqual(journal.map((l) => ["incomplete:output_cap", l.record.output_caps, l.record.cost_micros]));
    // Every arm session's record carries what its meter counted: here no lost call, and no allowance stop, since a session cap stop is neither.
    expect(run.input.records.map((r) => r.meter_stops)).toEqual(Array(3).fill({ unknown_calls: 0, allowance_stops: 0 }));
    expect(receipts.map((r) => r.meter_stops)).toEqual(Array(3).fill({ unknown_calls: 0, allowance_stops: 0 }));
    // A model with no caps runs the same task to its answer, and its record carries no output_caps.
    const free = await runHost("claude", { script: chatty });
    expect(free.run.input.records.map((r) => [r.termination.kind, r.output_caps, r.outcome_state])).toEqual(Array(3).fill(["completed", undefined, "pass"]));
    expect(free.run.stop_subcodes).toEqual({});
  }, 300_000);

  // Value: protects=a judge reply the provider marks as a refusal is recorded as unknown, never as a format drop: one request, no retry, no judge_detail, no diagnostics file, no incomplete:judge_format, and judge_format_drops stays the count of records that carry a dropped reply; fails_when=a refusal is asked for again, or is counted in judge_format_drops and stop_subcodes as if the judge had written bad JSON; why_new=the format retry and drop used to run on any reply that did not read; seam=runOnHost's adjudication through the metering proxy with a refusal part in the judge's reply; no_claim=how often a live judge refuses
  test("a judge reply the provider marks refused is unknown with no retry, and is not a format drop", async () => {
    const prompts: string[] = [];
    const judge: ResponsesScript = (turn) => {
      const prompt = firstUser(turn.body);
      if (!prompt.includes("You are grading one answer")) return codexModel(turn);
      prompts.push(prompt);
      return [{ type: "refusal", text: "I can't help with grading this." }];
    };
    const { run, root } = await runHost("claude", { judge: true, responses: judge });
    expect(prompts).toHaveLength(3);
    expect(run.input.records.map((r) => [r.judge, r.judge_detail, r.outcome_state ?? null])).toEqual(Array(3).fill(["unknown", undefined, null]));
    expect([run.judge_format_drops, run.stop_subcodes, run.input.stops]).toEqual([0, {}, []]);
    expect(existsSync(join(root, "out", "diagnostics"))).toBe(false);
    const lines = readFileSync(join(root, "out", "adjudication.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.judgment, l.parse, l.format, l.attempts, l.provider_stop])).toEqual(Array(3).fill(["unknown", "empty", null, 1, { class: "refusal", signal: "completed", refusal_part: true }]));

    // The provider's stop outranks the text: a refused reply that still holds a readable pass is unknown, not a pass.
    const both: ResponsesScript = (turn) => (firstUser(turn.body).includes("You are grading one answer") ? [{ type: "message", text: JSON.stringify({ verdict: "pass", reason: "It greets the user.", evidence_quotes: [], criteria: [] }) }, { type: "refusal", text: "I can't help with grading this." }] : codexModel(turn));
    const kept = await runHost("claude", { judge: true, responses: both });
    expect(kept.run.input.records.map((r) => [r.judge, r.judge_detail, r.outcome_state ?? null])).toEqual(Array(3).fill(["unknown", undefined, null]));
    expect([kept.run.judge_format_drops, kept.run.stop_subcodes]).toEqual([0, {}]);
    const keptLines = readFileSync(join(kept.root, "out", "adjudication.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(keptLines.map((l) => [l.judgment, l.parse, l.format, l.verdict, l.provider_stop.class])).toEqual(Array(3).fill(["unknown", "malformed", null, null, "refusal"]));
  }, 300_000);

  // Value: protects=a dropped judgment's raw reply is kept only in a private diagnostics file (0600, in a 0700 folder, redacted and cut), and nothing the judge wrote reaches the adjudication journal, the cell journal or the mirror; fails_when=judge text lands in a public sink, or the diagnostics file is readable by others or mirrored; why_new=the structured judge's retry and drop; seam=runOnHost's adjudication and mirrorRun; no_claim=other tools that copy the output folder whole
  test("a dropped judgment keeps the judge's reply in a private diagnostics file and in no public sink", async () => {
    const PLANTED = "sealed-judge-words-41c7";
    const judge: ResponsesScript = (turn) => (firstUser(turn.body).includes("You are grading one answer") ? [{ type: "message", text: "Not JSON: " + PLANTED }] : codexModel(turn));
    const { run, root } = await runHost("claude", { judge: true, responses: judge });
    const out = join(root, "out");
    expect([run.judge_format_drops, run.stop_subcodes]).toEqual([3, { "incomplete:judge_format": 3 }]);
    const folder = join(out, "diagnostics", "judge-format");
    const files = readdirSync(folder);
    expect(files).toHaveLength(3);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    for (const f of files) {
      expect(statSync(join(folder, f)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(folder, f), "utf8")).toContain(PLANTED);
    }
    for (const r of run.input.records) {
      expect(r.judge_detail?.snippet).toMatch(/^diagnostics\/judge-format\/[0-9a-f-]+\.json$/);
      expect(JSON.stringify({ ...r, turns: [] })).not.toContain(PLANTED);
    }
    expect(readFileSync(join(out, "adjudication.ndjson"), "utf8")).not.toContain(PLANTED);
    expect(JSON.stringify(readFileSync(join(out, "cells.ndjson"), "utf8").trim().split("\n").map((l) => ({ ...JSON.parse(l).record, turns: [] })))).not.toContain(PLANTED);
    const dest = join(root, "mirror");
    const mirrored = mirrorRun(out, dest);
    expect(existsSync(join(dest, "diagnostics"))).toBe(false);
    for (const file of mirrored) expect([file, readFileSync(file, "utf8").includes(PLANTED), readFileSync(file, "utf8").includes("judge-format/")]).toEqual([file, false, false]);
  }, 300_000);

  // Value: protects=--resume reuses every journaled session whose key still matches and spends nothing on it; a changed key stops with E_CACHE_STALE naming the changed part before any session runs; --repair reruns exactly the stale cells and journals them; fails_when=resume reruns a finished cell, runs over a changed key, or repair skips a stale cell; why_new=U10 done criterion (stale-cache conformance, --resume and --repair); seam=runOnHost's reuse and staleParts, readJournal, cells.ndjson; no_claim=the CLI's proxy recovery order, which recoverRun's own tests cover
  // Value: protects=a task with a persona runs end to end on Claude Code: the question no reply covers goes to the policy's usersim model as one request with no tools and a small output cap, through its own slot under the run's lease, the answer reaches the agent as its next user message, the persona never reaches the agent's requests, and the usersim meter adds to the run's spend and to usersim.ndjson; fails_when=the persona task gets the fallback, the usersim request bypasses the proxy or the lease, its spend goes uncounted, or the persona reaches the agent; why_new=GST-273 (U10b) done criterion; seam=runOnHost's usersim slot, hostDriver's freeform, personaPrompt; no_claim=a real usersim model's answers
  test("a persona task gets the usersim model's free-form answer, metered under the run's lease", async () => {
    const { run, root, h } = await runHost("claude", { persona: true, script: personaModel, responses: personaResponses });
    expect(run.calibrationFailures).toEqual([]);
    expect(run.input.records.map((r) => [r.arm, r.termination.kind, r.turns.at(-1)])).toEqual(["before", "after", "none"].map((arm) => [arm, "completed", "HELLO from the task, noted."]));
    const usersim = policy.policy.defaults.usersim;
    const asks = h.upstream.filter((u) => new URL(u.url).pathname.endsWith("/v1/responses"));
    expect(asks).toHaveLength(3);
    for (const u of asks) {
      expect([u.body.model, u.body.tools, u.body.max_output_tokens, u.body.reasoning]).toEqual([usersim, undefined, PERSONA_MAX_OUTPUT_TOKENS, { effort: PERSONA_REASONING_EFFORT }]);
      expect(JSON.stringify(u.body.input)).toContain(PERSONA);
      expect(JSON.stringify(u.body.input)).toContain("strongest evidence");
    }
    const agent = h.upstream.filter((u) => new URL(u.url).pathname.endsWith("/v1/messages")).map((u) => JSON.stringify(u.body));
    expect(agent.filter((b) => b.includes(PERSONA_ANSWER)).length).toBeGreaterThan(0);
    expect(agent.some((b) => b.includes(PERSONA))).toBe(false);
    for (const arm of ["before", "after", "none"]) {
      const events = readFileSync(join(root, "out", "runs", MODELS.claude, arm, "hello", "r1-t0", "host", "usersim.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(events.find((e) => e.kind === "prose")).toMatchObject({ source: "freeform", reply: PERSONA_ANSWER, approves: false });
    }
    const metered = readFileSync(join(root, "out", "usersim.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(metered.map((m) => [m.cell.arm, m.usersim_model, m.usersim_route, m.answers]).sort()).toEqual(["after", "before", "none"].map((arm) => [arm, usersim, "openai /v1/responses", 1]));
    expect(metered.every((m) => m.cost_micros > 0)).toBe(true);
    const leased = [...h.ledger.reservations.values()].filter((r) => r.cell.model === usersim);
    expect(leased.map((r) => [r.lease_id, r.state, r.cell.task])).toEqual(Array(3).fill(["lease-test", "settled", "hello-usersim"]));
    expect(leased.reduce((n, r) => n + r.spent_micros!, 0)).toBe(metered.reduce((n, m) => n + m.cost_micros, 0));
    expect(run.spent).toBe([...h.ledger.reservations.values()].reduce((n, r) => n + (r.spent_micros ?? 0), 0));
  }, 300_000);

  test("--resume reuses matching cells, a changed key stops with E_CACHE_STALE, and --repair reruns the stale cells", async () => {
    let sessions = 0;
    const responses: ResponsesScript = (turn) => {
      if (firstUser(turn.body) === "Say hello." && turn.outputs.size === 0) sessions++;
      return codexModel(turn);
    };
    const first = await runHost("codex", { responses });
    const out = join(first.root, "out");
    const journal = () => readFileSync(join(out, "cells.ndjson"), "utf8").trim().split("\n");
    expect(journal()).toHaveLength(3);

    expect(sessions).toBeGreaterThanOrEqual(3);
    sessions = 0;
    const resumed = await runHost("codex", { root: first.root, responses, extra: { reuse: readJournal(out) } });
    expect(resumed.run.stale).toEqual([]);
    expect(resumed.run.input.records.map((r) => [r.arm, r.termination.kind])).toEqual(first.run.input.records.map((r) => [r.arm, r.termination.kind]));
    expect(sessions).toBe(0);
    expect(journal()).toHaveLength(3);

    const changed = { image_digest: null, recipe: "test", host_version: "test", adapter_sha256: "changed", isolation: "process", verifier: "test" } as const;
    const stale = await runHost("codex", { root: first.root, responses, extra: { reuse: readJournal(out), keyBase: changed } });
    expect(stale.run.stale.map((s) => s.code)).toEqual(["E_CACHE_STALE", "E_CACHE_STALE", "E_CACHE_STALE"]);
    expect(stale.run.stale[0]!.message).toContain("changed: adapter_sha256");
    expect(stale.run.spent).toBe(0);
    expect(stale.run.input.records).toEqual([]);

    const repaired = await runHost("codex", { root: first.root, responses, extra: { reuse: readJournal(out), keyBase: changed, repair: true } });
    expect(repaired.run.stale).toEqual([]);
    expect(repaired.run.input.records.map((r) => r.arm)).toEqual(["before", "after", "none"]);
    expect(sessions).toBeGreaterThanOrEqual(3);
    expect(journal()).toHaveLength(6);
    expect([...readJournal(out).values()].every((e) => e.key.parts.adapter_sha256 !== undefined)).toBe(true);
  }, 300_000);

  // Value: protects=the judge is keyed apart from the agent's session: --resume with a new judge model or rubric judges every journaled session again from its journaled answer and evidence and reruns none of them, with the same judge it judges nothing, and a changed agent key (with --repair) reruns the session and judges it again; every judge request marks the task's shared prefix for Anthropic's prompt cache; fails_when=a judge change reruns or refuses agent sessions (a rubric edit in the tasks sidecar, a sidecar named by --ext in a subfolder, or the lock on disk included), a change to any other file in the tasks directory goes unnoticed, a reused judgment from another judge counts, an agent change keeps the old judgment, or the judge's request loses its cache marker; why_new=the Captain's brief for GEVA-563 (take the judge out of the agent-session cache key, test both directions); seam=runOnHost's reuse, needsJudgment and adjudicate, judgeKey, cells.ndjson; no_claim=a real judge model's answers or the provider's cache hit rate
  test("a judge change judges journaled sessions again without rerunning them, and an agent change reruns and judges them", async () => {
    let sessions = 0;
    const script: Script = (turn) => {
      if (firstUser(turn.body).includes("Say hello.")) sessions++;
      return claudeModel(turn);
    };
    const judged: Array<Record<string, any>> = [];
    const responses: ResponsesScript = (turn) => {
      if (!JSON.stringify(turn.body.input).includes("You are grading one answer")) return codexModel(turn);
      judged.push(turn.body);
      return [{ type: "message", text: "VERDICT: " + ruling }];
    };
    let ruling = "done";
    const root = mkdtempSync(join(tmpdir(), "gse-runhost-"));
    const tasks = join(root, "tasks");
    const sidecar = (rubric: string) => {
      writeFileSync(join(tasks, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { hello: { judge: rubric } } }));
      writeFileSync(join(tasks, "tasks.lock.json"), JSON.stringify({ rubric }));
    };
    mkdirSync(tasks, { recursive: true });
    sidecar("The answer greets the user.");
    writeFileSync(join(tasks, "fixture.txt"), "first\n");
    const first = await runHost("claude", { root, judge: true, script, responses });
    const out = join(first.root, "out");
    const journal = () => readFileSync(join(out, "cells.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(first.run.input.records.map((r) => r.judge)).toEqual(["done", "done", "done"]);
    expect([sessions >= 3, judged.length, journal().length]).toEqual([true, 3, 3]);
    const firstKeys = new Set(journal().map((e) => e.judge_key));
    expect([firstKeys.size, journal().every((e) => typeof e.judge_key === "string" && Array.isArray(e.delta?.added))]).toEqual([1, true]);
    expect(new Set(judged.map((b) => b.prompt_cache_key)).size).toBe(1);
    for (const body of judged) {
      expect(body.input[0].content.map((b: any) => b.type)).toEqual(["input_text", "input_text"]);
      expect(body.input[0].content[0].text).toContain("The answer greets the user.");
      expect(body.input[0].content[0].text).not.toContain("HELLO from the task.");
      expect(body.input[0].content[1].text).toContain("HELLO from the task.");
    }

    const again = async (extra: Partial<HostRunInput>) => {
      sessions = 0;
      judged.length = 0;
      const r = await runHost("claude", { root: first.root, judge: true, script, responses, extra: { reuse: readJournal(out), ...extra } });
      return { run: r.run, sessions, judged: judged.map((b) => b.model) };
    };
    const same = await again({});
    expect([same.run.stale, same.sessions, same.judged, same.run.input.records.map((r) => r.judge), journal().length]).toEqual([[], 0, [], ["done", "done", "done"], 3]);

    const otherJudge = await again({ judgeModel: "gpt-6-astra" });
    expect([otherJudge.run.stale, otherJudge.sessions, otherJudge.judged, otherJudge.run.input.records.map((r) => r.judge), journal().length]).toEqual([[], 0, Array(3).fill("gpt-6-astra"), ["done", "done", "done"], 6]);
    expect(new Set(journal().slice(3).map((e) => e.judge_key)).size).toBe(1);
    expect(firstKeys.has(journal().at(-1).judge_key)).toBe(false);
    const agentPart = (e: any) => JSON.stringify([e.cell, e.key, e.record.turns, e.delta]);
    expect(journal().slice(3).map(agentPart).sort()).toEqual(journal().slice(0, 3).map(agentPart).sort());
    const lines = readFileSync(join(out, "adjudication.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.slice(-3).map((l) => [l.judge_model, l.judgment])).toEqual(Array(3).fill(["gpt-6-astra", "done"]));

    // Under the new rubric the judge rules the other way: each session's trial.json follows the new judgment, as the journal does.
    const receipts = () => journal().slice(-3).map((e) => [e.record.judge, JSON.parse(readFileSync(join(out, "runs", e.cell.model.replaceAll("/", "_"), e.cell.arm, e.cell.task, "r" + e.cell.round + "-t" + e.cell.trial, "trial.json"), "utf8")).record.judge]);
    expect(receipts()).toEqual(Array(3).fill(["done", "done"]));
    sidecar("The answer greets the user by name.");
    ruling = "not_done";
    const newRubric = await again({ judgeModel: "gpt-6-astra", entries: { hello: { judge: "The answer greets the user by name." } } });
    ruling = "done";
    expect([newRubric.run.stale, newRubric.sessions, newRubric.judged.length, journal().length]).toEqual([[], 0, 3, 9]);
    expect(newRubric.run.input.records.map((r) => r.judge)).toEqual(["not_done", "not_done", "not_done"]);
    expect(receipts()).toEqual(Array(3).fill(["not_done", "not_done"]));

    writeFileSync(join(tasks, "fixture.txt"), "second\n");
    const fixture = await again({ judgeModel: "gpt-6-astra", entries: { hello: { judge: "The answer greets the user by name." } } });
    expect([fixture.run.stale.map((s) => s.code), fixture.run.stale.every((s) => s.message.includes("changed: fixture_tree")), fixture.sessions, fixture.judged.length]).toEqual([["E_CACHE_STALE", "E_CACHE_STALE", "E_CACHE_STALE"], true, 0, 0]);

    const changed = { image_digest: null, recipe: "test", host_version: "test", adapter_sha256: "changed", isolation: "process", verifier: "test" } as const;
    const stale = await again({ keyBase: changed });
    expect([stale.run.stale.map((s) => s.code), stale.sessions, stale.judged.length]).toEqual([["E_CACHE_STALE", "E_CACHE_STALE", "E_CACHE_STALE"], 0, 0]);
    const rubrics = join(tasks, "meta", "rubrics.json");
    mkdirSync(join(tasks, "meta"));
    writeFileSync(rubrics, JSON.stringify({ schema_version: 1, tasks: { hello: { judge: "The answer greets the user." } } }));
    const repaired = await again({ keyBase: changed, repair: true, sidecar: rubrics });
    expect([repaired.run.stale, repaired.sessions >= 3, repaired.judged, repaired.run.input.records.map((r) => r.judge)]).toEqual([[], true, Array(3).fill("gpt-6.1-sol"), ["done", "done", "done"]]);
    expect(journal().slice(-3).every((e) => e.key.parts.adapter_sha256 !== journal()[0].key.parts.adapter_sha256 && firstKeys.has(e.judge_key))).toBe(true);

    writeFileSync(rubrics, JSON.stringify({ schema_version: 1, tasks: { hello: { judge: "The answer greets the user warmly." } } }));
    const custom = await again({ keyBase: changed, sidecar: rubrics, entries: { hello: { judge: "The answer greets the user warmly." } } });
    expect([custom.run.stale, custom.sessions, custom.judged.length]).toEqual([[], 0, 3]);
    writeFileSync(join(tasks, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { hello: { judge: "A leftover rubric nothing loads." } } }));
    const leftover = await again({ keyBase: changed, sidecar: rubrics, entries: { hello: { judge: "The answer greets the user warmly." } } });
    expect([leftover.run.stale, leftover.sessions, leftover.judged.length]).toEqual([[], 0, 0]);
  }, 600_000);

  // Value: protects=skill-eval runs a persona task on Codex end to end: the model's request_user_input_async question goes to the policy's usersim model through its own slot, the answer comes back as the next user message, and every Codex session pins the reasoning effort codex 0.166.0's catalog gives its model (low for gpt-6.1-sol) in init.json; fails_when=a Codex persona task gets the fallback, the question is lost, or a session runs on Codex's own default effort; why_new=interactive tasks on Codex and the effort pin; seam=runOnHost's session, hostDriver, catalogEffort; no_claim=a real usersim model's answers
  test("a persona task on Codex gets the usersim answer by exec resume, and every Codex session pins the catalog's effort", async () => {
    const responses: ResponsesScript = (turn) => {
      const first = firstUser(turn.body);
      if (first.startsWith("Calibration check.")) return codexModel(turn);
      if (first !== "Say hello.") return [{ type: "message", text: "Mostly sourdough." }];
      if (turn.users.length === 1 && !turn.outputs.has("call_q")) return [{ type: "call", id: "call_q", name: "request_user_input_async", args: { questions: [{ title: "What do you bake most?" }] } }];
      if (turn.users.length === 1) return [{ type: "message", text: "Waiting for your answer." }];
      return [{ type: "message", text: "HELLO, you bake: " + turn.users.at(-1) }];
    };
    const { run, root } = await runHost("codex", { persona: true, responses });
    const hello = run.input.records.filter((r) => r.task === "hello");
    expect(hello.map((r) => [r.arm, r.termination.kind, r.asked.length])).toEqual([["before", "completed", 1], ["after", "completed", 1], ["none", "completed", 1]]);
    expect(hello.every((r) => r.turns.at(-1) === "HELLO, you bake: Mostly sourdough.")).toBe(true);
    expect(hello.map((r) => r.unanswered)).toEqual([0, 0, 0]);
    expect(readFileSync(join(root, "out", "usersim.ndjson"), "utf8").trim().split("\n")).toHaveLength(3);
    const inits = readdirSync(join(root, "out"), { recursive: true }).map(String).filter((p) => p.endsWith("host/init.json")).map((p) => JSON.parse(readFileSync(join(root, "out", p), "utf8")));
    expect(inits.length).toBeGreaterThan(3);
    expect(inits.every((i) => i.reasoning_effort === "low" && i.argv.includes('model_reasoning_effort="low"'))).toBe(true);
  }, 300_000);

  // Value: protects=a session's meter counts cover both of its slots: when the persona's slot runs out of allowance, the arm's record carries that allowance stop and files as budget_exhausted; fails_when=only the arm slot's counts are kept, so a persona's spent allowance reads as a sandbox error; why_new=meter_stops was read from the arm's slot alone; seam=runOnHost with the persona's slot bound at an allowance no call fits; no_claim=a persona's lost send, which the proxy tests count
  test("a persona slot that runs out of allowance is counted on the arm's record, which files as budget_exhausted", async () => {
    const { run } = await runHost("claude", {
      persona: true, script: personaModel, responses: personaResponses,
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), bind: async (request) => h.proxy.bind(request.cell.task === "hello-usersim" ? { ...request, allowance_micros: 1 } : request) }),
    });
    expect(run.calibrationFailures).toEqual([]);
    expect(run.input.records.map((r) => [r.arm, r.termination, r.meter_stops, r.outcome_state])).toEqual(["before", "after", "none"].map((arm) => [arm, { kind: "missing", code: "E_ALLOWANCE" }, { unknown_calls: 0, allowance_stops: 1 }, "budget_exhausted"]));
    expect(run.stop_subcodes).toEqual({ budget_exhausted: 3 });
  }, 300_000);

  // Value: protects=calibration passes on both hosts against the fake upstream (each skill arm quotes its own sentinel and shows the read, none answers NO-SKILL, the shell output comes back, the user simulator round trip completes on Claude Code), then the trials run in every arm, each metered, and U6's verdict reads them; fails_when=a check passes without its evidence, a session's cost is not metered, or the loop skips an arm; why_new=U10 done criterion (calibration passes on both hosts against the fake upstream); seam=runOnHost, calibrationProbes, judgeCalibration, the adapters; no_claim=a real model, Docker isolation or the egress lock, which the Docker rig covers
  for (const host of ["claude", "codex"] as const) {
    test("calibration passes and the trials run on " + host, async () => {
      const { run, root } = await runHost(host, { interactive: host === "claude" });
      expect(run.calibrationFailures).toEqual([]);
      expect(run.input.calibration[MODELS[host]]).toEqual({ skill: true, none: true, shell: true, config: null, usersim: host === "claude" ? true : null, egress: true });
      expect(run.input.records.map((r) => [r.arm, r.termination.kind, r.opened])).toEqual([["before", "completed", false], ["after", "completed", false], ["none", "completed", null]]);
      expect(run.input.records.every((r) => (r.cost_micros ?? 0) > 0)).toBe(true);
      expect(run.spent).toBeGreaterThan(0);
      expect(decide(run.input, DEFAULT_OPTIONS).exit_code).not.toBe(3);
      expect(existsSync(join(root, "out", "progress.json"))).toBe(true);
    }, 300_000);
  }

  // Value: protects=on both hosts a base arm (inferred from a rendered skill folder, the base minus the skill plus the skill's overlay), a stack arm at the edit, none (the base minus the skill), a placebo and bare calibrate against the fake upstream (each skill-holding arm quotes its own sentinel where the host reads it, including Codex's gstack-<skill> render, none and bare answer NO-SKILL, and the base's gstack-skill-start prints the pinned proactive and session-kind values through the host's shell) and then run every trial; fails_when=an arm misses its skill or sees another arm's, CALIBRATION_CONFIG stays null with a base, or a trial is skipped; why_new=GST-272 done criteria (base, stack and placebo arms end to end on both hosts; calibration passes with a base arm); seam=installArms, runOnHost's arm installs, calibrationProbes' config check; no_claim=gstack's real setup or Docker isolation, which the Docker tier covers
  for (const host of ["claude", "codex"] as const) {
    test("base, stack and placebo arms calibrate and run on " + host, async () => {
      const { run } = await runHost(host, { interactive: host === "claude", stack: stackArms(host) });
      expect(run.calibrationFailures).toEqual([]);
      expect(run.input.calibration[MODELS[host]]).toEqual({ skill: true, none: true, shell: true, config: true, usersim: host === "claude" ? true : null, egress: true });
      expect(run.input.records.map((r) => [r.arm, r.termination.kind])).toEqual([["before", "completed"], ["after", "completed"], ["none", "completed"], ["placebo", "completed"], ["bare", "completed"]]);
    }, 300_000);
  }

  // Value: protects=on Claude Code's real CLI, calibration sees a read of the arm's copy through a for loop whose last grep misses (so the host marks the call failed, as a loop over more than one path does) and through $(...), proven by the arm's sentinel in the call's output, while a sentinel the model only types, in its answer or in an echo, still stops the run with CALIBRATION_SKILL; fails_when=a shell-indirect read fails calibration, or a typed sentinel passes it; why_new=U11 row 3 (GEVA-54): Haiku 5.5 read before2's copy through a for loop and calibration reported no read; seam=parseClaudeCode, skillUse's sentinel proof, runOnHost's calibration sessions; no_claim=every shell form a model might use, which tests/adapters/transcript.test.ts covers further
  test("a read through a shell loop or substitution passes calibration on claude, and a typed sentinel does not", async () => {
    const loop = "for f in ~/.claude/skills/" + SKILL + "/SKILL.md ~/.claude/skills/gstack/" + SKILL + '/SKILL.md; do grep -n "gstack-evals-sentinel" "$f"; done';
    const indirect: Script = (turn) => {
      if (!firstUser(turn.body).includes("gstack-evals-sentinel")) return claudeModel(turn);
      if (!turn.results.has("toolu_read")) return [{ type: "tool_use", id: "toolu_read", name: "Bash", input: { command: JSON.stringify(turn.body).includes("arm after") ? "tail -n 2 $(find ~/.claude/skills -name SKILL.md)" : loop, description: "Find the sentinel" } }];
      return [{ type: "text", text: turn.results.get("toolu_read")!.text.match(SENTINEL_RE)?.[0] ?? NO_SKILL }];
    };
    const read = await runHost("claude", { script: indirect, calibrateOnly: true });
    expect(read.run.calibrationFailures).toEqual([]);
    expect(read.run.input.calibration[MODELS.claude]?.skill).toBe(true);
    const typed: Script = (turn) => {
      if (!firstUser(turn.body).includes("gstack-evals-sentinel")) return claudeModel(turn);
      const body = JSON.stringify(turn.body);
      const arm = body.includes("arm after") ? "after" : body.includes("arm before") ? "before" : null;
      if (!arm) return [{ type: "text", text: NO_SKILL }];
      if (arm === "after" && !turn.results.has("toolu_echo")) return [{ type: "tool_use", id: "toolu_echo", name: "Bash", input: { command: "echo '" + sentinelFor(NONCE, arm) + "'", description: "Echo" } }];
      return [{ type: "text", text: sentinelFor(NONCE, arm) }];
    };
    const guessed = await runHost("claude", { script: typed, calibrateOnly: true });
    expect(guessed.run.calibrationFailures.map((f) => f.code + " " + f.message)).toEqual(["before", "after"].map((arm) => "CALIBRATION_SKILL arm " + arm + " on claude, model " + MODELS.claude + ": the calls show no read of the arm's copy; read: nothing"));
  }, 300_000);

  // Value: protects=on Codex's real CLI, calibration sees a read of the arm's copy through a for loop over a glob, proven by the arm's sentinel in the command's output; fails_when=a shell-indirect read fails calibration on Codex; why_new=U11 row 3 (GEVA-54); seam=parseCodex, skillUse's sentinel proof, runOnHost's calibration sessions; no_claim=every shell form a model might use
  test("a read through a shell loop over a glob passes calibration on codex", async () => {
    const loop: ResponsesScript = (turn) => {
      if (!firstUser(turn.body).includes("gstack-evals-sentinel")) return codexModel(turn);
      if (!turn.outputs.has("call_loop")) return [{ type: "shell", id: "call_loop", cmd: 'for f in ~/.codex/skills/*/SKILL.md; do grep -n "gstack-evals-sentinel" "$f"; done' }];
      return [{ type: "message", text: turn.outputs.get("call_loop")!.match(SENTINEL_RE)?.[0] ?? NO_SKILL }];
    };
    const { run } = await runHost("codex", { responses: loop, calibrateOnly: true });
    expect(run.calibrationFailures).toEqual([]);
    expect(run.input.calibration[MODELS.codex]?.skill).toBe(true);
  }, 300_000);

  // Value: protects=a leak into the none arm's HOME and an open egress path each stop the run with exit 3 and the check's code, naming the arm, host and model, and no trial runs; fails_when=a leak or open egress still runs trials or exits anything but 3; why_new=U10 scope (calibration checks and their CALIBRATION_* codes); seam=judgeCalibration, runOnHost; no_claim=none beyond protects
  test("a leak into none and an open egress path stop the run with exit 3 before any trial", async () => {
    const { run } = await runHost("codex", { leakInto: "none", egressOpen: true });
    expect(run.calibrationFailures.map((f) => f.code)).toEqual(["CALIBRATION_NONE_LEAK", "CALIBRATION_EGRESS"]);
    expect(run.calibrationFailures[0]!.message).toContain("arm none on codex, model gpt-6.1-sol: the answer quoted the sentinel of after");
    expect(run.input.records).toEqual([]);
    expect(decide(run.input, DEFAULT_OPTIONS).exit_code).toBe(3);
  }, 300_000);

  // Value: protects=--calibrate's run stops after calibration on both hosts: every check passes and no trial runs; fails_when=a trial runs after calibration or the result is lost; why_new=--calibrate (U10's unbuilt flag); seam=runOnHost's calibrateOnly; no_claim=the CLI's calibration.json, which tests/cli/fake-host.test.ts covers
  test("calibrateOnly runs calibration on both hosts and no trial", async () => {
    for (const host of ["claude", "codex"] as const) {
      const { run, root } = await runHost(host, { interactive: host === "claude", calibrateOnly: true });
      expect(run.calibrationFailures).toEqual([]);
      expect(run.input.calibration[MODELS[host]]).toEqual({ skill: true, none: true, shell: true, config: null, usersim: host === "claude" ? true : null, egress: true });
      expect([run.input.records, run.stopped, existsSync(join(root, "out", "runs"))]).toEqual([[], false, false]);
      expect(run.spent).toBeGreaterThan(0);
    }
  }, 300_000);

  // Value: protects=the rerun stage runs only for the models with a red task, so a multi-model run where one model goes red reruns that model alone and U6 still decides; fails_when=round 2 reruns every model, which spends on cells no rerun is owed for and makes decide throw; why_new=Capy's review of #67; seam=runOnHost's round(2, red models), rerunPlan; no_claim=none beyond protects
  test("only the model with a red task reruns", async () => {
    const { run } = await runHost("claude", { models: [MODELS.claude, RED_MODEL] });
    expect(run.calibrationFailures).toEqual([]);
    const second = run.input.records.filter((r) => r.round === 2);
    expect([second.length, [...new Set(second.map((r) => r.model))]]).toEqual([3, [RED_MODEL]]);
    expect(decide(run.input, DEFAULT_OPTIONS).models.map((m) => [m.model, m.rerun?.red ?? []])).toEqual([[MODELS.claude, []], [RED_MODEL, ["hello"]]]);
  }, 300_000);

  // Value: protects=a round whose worst case passes the cap is not started, so a cap stop keeps only complete paired cells and the run stops with CAP_STOP; fails_when=a partial round runs or the stop is lost; why_new=U10 conformance (cap stop) in the real-host loop; seam=runOnHost's round guard; no_claim=none beyond protects
  test("a round past the cap is not started: CAP_STOP with no partial cells", async () => {
    const { run } = await runHost("codex", { cap: 1 });
    expect(run.calibrationFailures).toEqual([]);
    expect(run.input.records).toEqual([]);
    expect(run.input.stops).toEqual([{ code: "CAP_STOP", model: null, subject: null }]);
    expect(run.stopped).toBe(true);
  }, 300_000);
});

describe("real-host readiness", () => {
  // Value: protects=a call a real host cannot run as asked is refused before the rig opens: a loadout arm (no installer, so it would run as an empty arm and pass calibration on NO-SKILL); a task with a user persona now runs, since the run loop gives it a free-form source (GST-273); fails_when=a loadout arm reaches the rig, or a persona task is still refused; why_new=Capy's review of #67, then GST-273 lifting the persona refusal; seam=hostReadiness; no_claim=the base, stack and placebo refusals, which tests/cli/preflight.test.ts covers
  test("a loadout arm is refused with E_USAGE, and a persona task is ready", () => {
    const call = (arms: ArmSpec[]) => ({ host: "claude" as const, arms: { arms, base: null, skill: null, notes: [] }, isolation: "docker" as const, item: "x", spendCap: 1 }) as unknown as Parameters<typeof hostReadiness>[0];
    const loose: ArmSpec = { name: "after", kind: "overlay", base: null, skill: SKILL, dir: "/tmp/after" };
    const loadout: ArmSpec = { name: "kit", kind: "loadout", manifest: { name: "kit", base: "gstack@" + "a".repeat(40), modules: [] } } as unknown as ArmSpec;
    expect(hostReadiness(call([loose, loadout]), [])?.message).toBe("loadout arm kit: a real host has no loadout install yet; use loose skill folders, none and bare");
    const tasks = [{ id: "ask", judge: false }, { id: "plain", judge: false }];
    expect(hostReadiness(call([loose]), tasks, { ask: { interactive: true, user: { persona: "A founder in a hurry." } } })).toBeNull();
    expect(hostReadiness(call([loose]), tasks, { ask: { interactive: true, user: { replies: { approach: "Approach B" } } } })).toBeNull();
  });
});

describe.skipIf(!HAS_CODEX_CLI)("--resume through the CLI's run layer, on Codex against a fake upstream", () => {
  // Value: protects=the CLI's --resume layer (run.json, the journal and the verdict), after an operation that died before writing the run's end: E_NOT_RESUMABLE for a directory with no run.json and for a run that ended on a terminal reason; a resumed run reuses every journaled cell, sends no task session upstream and names the run it resumed; a changed arm stops with E_CACHE_STALE before any trial, and --repair reruns only that arm's cell under a new verdict id while the run the line item funds keeps its id; a terminal reason in the verdict's own format (code, then detail) is E_NOT_RESUMABLE; --repair without --resume is E_USAGE; fails_when=resume reruns a finished cell, runs over a changed arm, loses the verdict's resumed_from, or accepts a terminal run; why_new=the Captain's brief for GST-271 (the --resume CLI path was tested only at runOnHost); seam=resolveCall's resume, runOnRealHost with the keyless rig in the Docker rig's place; no_claim=preflight on a real host and the Docker rig (the Docker tier), and proxy recovery after a crash (recoverRun's own tests)
  test("--resume reuses the journal, refuses stale and terminal runs, and --repair reruns the changed arm", async () => {
    const h = harness(() => [], { responses: codexModel });
    open.push(h);
    const root = mkdtempSync(join(tmpdir(), "gse-resume-cli-"));
    const after = armDir(root, "after");
    const tasks = join(root, "tasks", "tasks.json");
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(tasks, JSON.stringify([{ id: "hello", prompt: "Say hello.", must: ["hello"] }]));
    const out = join(root, "out");
    const env = { OPENAI_API_KEY: "fake-openai-value" };
    const argv = (extra: string[]) => ["--arms", "before=" + armDir(root, "before") + ",after=" + after + ",none", "--tasks", tasks, "--host", "codex", "--model", MODELS.codex, "--trials", "1", "--spend-cap", "25", "--item", "resume-test", "--isolation", "docker", "--no-noise-floor", "--out", out, ...extra];
    const call = (extra: string[]) => {
      const parsed = parseFlags(argv(extra), SKILL_EVAL_FLAGS, env);
      if (typeof parsed === "string") throw new Error(parsed);
      const c = resolveCall(parsed, env);
      if ("code" in c) throw new Error(c.code + " " + c.message);
      return c;
    };
    const report = preflight(call([]), { env, dryRun: true, host: () => null });
    const go = async (extra: string[]) => {
      const io = collect();
      const code = await runOnRealHost(call(extra), report, io, env, false, (c, o) => rig(h, "codex", c.arms.arms, { nonce: o.nonce }));
      return { code, ...io.text() };
    };
    const asked = () => h.upstream.filter((u) => JSON.stringify(u.body).includes("Say hello.")).length;
    const runFile = join(out, "run.json");
    const died = () => {
      const { ended: _, ...live } = JSON.parse(readFileSync(runFile, "utf8"));
      writeFileSync(runFile, JSON.stringify(live));
    };
    const verdict = () => JSON.parse(readFileSync(join(out, "verdict.json"), "utf8"));

    const empty = await go(["--resume", join(root, "nothing")]);
    expect([empty.code, empty.err]).toEqual([2, expect.stringContaining("E_NOT_RESUMABLE")]);
    expect(empty.err).toContain("holds no run.json");

    const first = await go([]);
    const v1 = verdict();
    expect([asked(), readFileSync(join(out, "cells.ndjson"), "utf8").trim().split("\n").length, v1.resumed_from]).toEqual([3, 3, null]);

    died();
    const again = await go(["--resume", out]);
    const v2 = verdict();
    expect([again.code, asked(), v2.resumed_from, v2.verdict_id]).toEqual([first.code, 3, v1.verdict_id, v1.verdict_id]);

    writeFileSync(join(after, "SKILL.md"), readFileSync(join(after, "SKILL.md"), "utf8") + "One more line.\n");
    died();
    const stale = await go(["--resume", out]);
    expect([stale.code, stale.err, asked()]).toEqual([2, expect.stringContaining("E_CACHE_STALE"), 3]);
    died();
    const repaired = await go(["--resume", out, "--repair", "after gained a line"]);
    const v3 = verdict();
    expect([repaired.code, asked(), v3.resumed_from, v3.verdict_id === v1.verdict_id, JSON.parse(readFileSync(runFile, "utf8")).run_id]).toEqual([first.code, 4, v1.verdict_id, false, v1.verdict_id]);

    writeFileSync(runFile, JSON.stringify({ ...JSON.parse(readFileSync(runFile, "utf8")), ended: { exit_code: 2, reasons: ["NOT_MEASURABLE 0 informative tasks"], committed: 0 } }));
    const terminal = await go(["--resume", out]);
    expect([terminal.code, terminal.err]).toEqual([2, expect.stringContaining("E_NOT_RESUMABLE the run ended on NOT_MEASURABLE")]);
    const loneFlags = parseFlags(argv(["--repair", "x"]), SKILL_EVAL_FLAGS, env);
    const lone = typeof loneFlags === "string" ? loneFlags : resolveCall(loneFlags, env);
    expect(lone).toMatchObject({ code: "E_USAGE", message: expect.stringContaining("give that run's out directory with --resume <out>") });
  }, 300_000);
});

describe.skipIf(!HAS_CODEX_CLI)("a stage of a shared budget through the CLI's run layer, on Codex against a fake upstream", () => {
  // Value: protects=a run that is one stage of a shared budget and stops on its cap leaves the stop in the ledger: its stage's close and the record carry it, and no later stage is admitted; fails_when=a real-host stage stops because its next round does not fit and the budget stays open to another stage, which would retry the cap stop under a new name; why_new=only the fake host recorded a stage's cap stop; seam=runOnRealHost with a rig whose lease is a real stage in a real local ledger; no_claim=the Docker rig's own lease and proxy, which the Docker tier covers
  test("a stage whose run stops on its cap keeps the stop in its close and in the record, and no later stage is admitted", async () => {
    const h = harness(() => [], { responses: codexModel });
    open.push(h);
    const root = mkdtempSync(join(tmpdir(), "gse-stage-stop-"));
    const tasks = join(root, "tasks", "tasks.json");
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(tasks, JSON.stringify([{ id: "hello", prompt: "Say hello.", must: ["hello"] }]));
    const record = join(root, "record");
    const item = "stage-stop";
    recordApproval(record, { action: "init", item, cap_micros: 25_000_000, quotes: [{ words: "keyless test, no model call", by: "tests/adapters", source: "tests/adapters/run-host.test.ts" }], admission: "warn" });
    const ledger = join(root, "ledger.sqlite");
    const env = { OPENAI_API_KEY: "fake-openai-value" };
    const parsed = parseFlags(["--arms", "before=" + armDir(root, "before") + ",after=" + armDir(root, "after") + ",none", "--tasks", tasks, "--host", "codex", "--model", MODELS.codex, "--trials", "1", "--spend-cap", "0.01", "--item", item, "--stage", "smoke", "--ledger", ledger, "--ledger-record", record, "--isolation", "docker", "--no-noise-floor", "--out", join(root, "out")], SKILL_EVAL_FLAGS, env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, env);
    if ("code" in call) throw new Error(call.code + " " + call.message);
    const report = preflight(call, { env, dryRun: true, host: () => null });
    const held = LocalLedger.open(ledger);
    const stage = openLease(record, held, { item, run_id: call.runId, stage: "smoke", amount_micros: call.spendCap! });
    const budget = stage.lease_id.slice(0, stage.lease_id.lastIndexOf("+"));
    const io = collect();
    const closes: unknown[] = [];
    const code = await runOnRealHost(call, report, io, env, false, (c, o) => ({
      ...rig(h, "codex", c.arms.arms, { nonce: o.nonce }),
      recovery: { lease_id: stage.lease_id, proxy_container: "none", journal: join(root, "journal.ndjson") },
      close: async (o) => {
        closes.push(o);
        const close = settleLease(record, held, stage.lease_id, undefined, o?.cap_stop);
        return { committed: close.spent_micros, unknown: 0, lease_id: stage.lease_id };
      },
    }));
    expect(code).toBe(2);
    expect(io.text().out).toContain("STOP: reason=budget_exhausted");
    expect(io.text().out).toContain("reasons: NOT_MEASURABLE 0 informative tasks, CAP_STOP");
    expect(h.upstream.filter((u) => JSON.stringify(u.body).includes("Say hello.")).length).toBe(0);
    // The stop rides the one close that settles the stage: there is no second ledger write that could fail and skip the teardown.
    expect(closes).toEqual([{ cap_stop: STAGE_STOP_SCOPE }]);
    expect(held.stages(budget).map((s) => [s.stage, s.state, s.close?.cap_stop])).toEqual([["smoke", "settled", STAGE_STOP_SCOPE]]);
    expect(recordedStop(record, budget)).toBe(STAGE_STOP_SCOPE);
    let refusal = "admitted";
    try {
      openLease(record, held, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 1_000_000 });
    } catch (error) {
      refusal = String((error as { code?: string }).code);
    }
    expect(refusal).toBe("CAP_STOP");
    held.close();
  }, 300_000);
});

describe.skipIf(!HAS_CLAUDE_CLI)("--mirror through the CLI's run layer, on Claude Code against a fake upstream", () => {
  // Value: protects=a real run's mirror holds its verdict and receipts (the cells, adjudication and usersim journals among them) with no path under the out dir or the temp root, no meter id and no transcript text, while the out dir's own receipts did carry such paths and text; the documented call's persona path runs through the CLI's run layer too; fails_when=a transcript turn, the persona, a judge dir, a meter id or any out-dir path reaches the mirror; why_new=GST-273 (U10b builds --mirror; GSTA-36's lesson to test the documented call's layer); seam=resolveCall, runOnRealHost with the keyless rig, mirrorReceipts; no_claim=preflight on a real host and the Docker rig
  test("a mirror holds no path under the out dir, no meter id and no transcript text", async () => {
    const h = harness(personaModel, { responses: personaResponses });
    open.push(h);
    const root = mkdtempSync(join(tmpdir(), "gse-mirror-cli-"));
    const tasks = join(root, "tasks", "tasks.json");
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(tasks, JSON.stringify([{ id: "hello", prompt: "Say hello.", must: ["hello"] }]));
    writeFileSync(join(root, "tasks", "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { hello: { user: { persona: PERSONA }, judge: "The answer greets the user." } } }));
    const out = join(root, "out");
    const mirror = join(root, "mirror");
    const env = { ANTHROPIC_API_KEY: "fake-anthropic-value", OPENAI_API_KEY: "fake-openai-value" };
    const parsed = parseFlags(["--arms", "before=" + armDir(root, "before") + ",after=" + armDir(root, "after") + ",none", "--tasks", tasks, "--host", "claude", "--model", MODELS.claude, "--trials", "1", "--spend-cap", "10", "--item", "mirror-test", "--isolation", "docker", "--no-noise-floor", "--out", out, "--mirror", mirror], SKILL_EVAL_FLAGS, env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, env);
    if ("code" in call) throw new Error(call.code + " " + call.message);
    const report = preflight(call, { env, dryRun: true, host: () => null });
    const io = collect();
    const code = await runOnRealHost(call, report, io, env, false, (c, o) => rig(h, "claude", c.arms.arms, { nonce: o.nonce }));
    mirrorReceipts(call, io, false);
    expect([code, io.text().out]).toEqual([JSON.parse(readFileSync(join(out, "verdict.json"), "utf8")).exit_code, expect.stringContaining("mirror: 6 files in " + mirror)]);
    const files = readdirSync(mirror).sort();
    expect(files).toEqual(["adjudication.ndjson", "cells.ndjson", "progress.json", "run.json", "usersim.ndjson", "verdict.json"]);
    const text = files.map((f) => readFileSync(join(mirror, f), "utf8")).join("\n");
    const raw = files.map((f) => readFileSync(join(out, f), "utf8")).join("\n");
    expect(raw).toContain(out);
    expect(raw).toContain("HELLO from the task, noted.");
    const said = new Set<string>();
    for (const arm of ["before", "after", "none"]) {
      for (const line of readFileSync(join(out, "runs", MODELS.claude, arm, "hello", "r1-t0", "host", "transcript.ndjson"), "utf8").trim().split("\n")) {
        const m = JSON.parse(line);
        const content = m.message?.content;
        if (typeof content === "string") said.add(content);
        for (const b of Array.isArray(content) ? content : []) if (b.type === "text" && b.text) said.add(b.text);
      }
    }
    expect([...said]).toEqual(expect.arrayContaining([expect.stringContaining("strongest evidence"), "HELLO from the task, noted."]));
    for (const leak of [out, realpathSync(out), root, realpathSync(root), tmpdir(), "Say hello.", PERSONA, PERSONA_ANSWER, ...said]) expect(text).not.toContain(leak);
    expect(text).not.toMatch(/\bm_[0-9a-f]{24}\b/);
    for (const r of h.ledger.reservations.values()) expect(text).not.toContain(r.cell.meter_id);
    const verdict = JSON.parse(readFileSync(join(mirror, "verdict.json"), "utf8"));
    expect(verdict.tasks.hello).toEqual(JSON.parse(readFileSync(join(out, "verdict.json"), "utf8")).tasks.hello);
    expect(verdict.spend).toMatchObject({ ledger: null, ledger_record: null, lease_id: null });
  }, 300_000);
});

describe("stack cells in the run loop (keyless)", () => {
  const OPUS = "claude-opus-5-5";
  const CHEAP = "claude-haiku-5-5";
  // Value: protects=a stack arm's session runs in its cell: in the Opus cell its slot admits the session's model and gpt-6.1-sol only, the driver gets the Codex config for that voice and the arm's namespaces, and the gstack keys land in the state root; in a cheap cell the slot admits the model alone and no voice or codex_reviews is on; arms without cells keep a slot for their model; the cell tree is the session key's arm tree; fails_when=a tstack or gstack arm runs without its voice (SOL UNAVAILABLE, scored as a loss), a cheap cell admits the voice, the state root keeps codex reviews off in a voice cell, or the key ignores the cell; why_new=#88 /ship Step 11 (both voices, rated high: cells and the Codex config never reached runOnHost); seam=runOnHost's session, HostRig.cells and driver, armCells, armTree; no_claim=Claude Code honouring the options, which the stack canary covers, and the Docker rig's cell images, which its tier covers
  test("cells reach the slot, the driver and the state root", async () => {
    const stack = stackArms("claude");
    const cells = armCells(stack.installs, [OPUS, CHEAP], policy, temp("cells"));
    expect(Object.keys(cells)).toEqual(["after"]);
    const slots = new Map<string, { arm: string; model: string; models: string[] }>();
    const seen: { arm: string; model: string; models: string[]; codex: unknown; namespaces: unknown; config: string }[] = [];
    await runHost("claude", {
      stack, models: [OPUS, CHEAP], calibrateOnly: true,
      rigOf: (h, arms) => ({
        ...rig(h, "claude", arms, { installs: stack.installs }),
        cells,
        bind: async (request) => {
          const binding = await h.proxy.bind(request);
          slots.set(binding.slot, { arm: request.cell.arm, model: request.cell.model, models: [...request.models] });
          return binding;
        },
        driver: (o) => ({
          async run(session) {
            const config = session.exec('cat "$GSTACK_STATE_ROOT/config.yaml"', 10_000).stdout;
            seen.push({ ...slots.get(o.proxy.slot)!, codex: o.codex ?? null, namespaces: o.skill?.namespaces ?? null, config });
            return { turns: ["done"], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: null, loaded_bytes: null };
          },
        }),
      }),
    });
    const of = (arm: string, model: string) => seen.filter((s) => s.arm === arm && s.model === model);
    expect(of("after", OPUS).length).toBeGreaterThan(0);
    for (const s of of("after", OPUS)) {
      expect(s.models).toEqual(["anthropic:" + OPUS, "openai:gpt-6.1-sol"]);
      expect(s.codex).toEqual({ provider: "openai", model: "gpt-6.1-sol" });
      expect(s.namespaces).toEqual(["gstack"]);
      expect(s.config).toContain("agent_model: host");
      expect(s.config).toContain("codex_reviews: enabled");
      expect(s.config).not.toContain("codex_reviews: disabled");
    }
    for (const s of of("after", CHEAP)) {
      expect(s.models).toEqual(["anthropic:" + CHEAP]);
      expect(s.codex).toBeNull();
      expect(s.config).toContain("agent_model: host");
      expect(s.config).toContain("codex_reviews: disabled");
      expect(s.config).not.toContain("codex_reviews: enabled");
    }
    for (const s of seen.filter((x) => x.arm !== "after")) {
      expect(s.models).toEqual(["anthropic:" + s.model]);
      expect(s.codex).toBeNull();
    }
    const installs = Object.fromEntries(stack.installs.map((i) => [i.name, i]));
    expect(armTree({ arms: installs, cells }, "after", OPUS)).toBe(cells.after![OPUS]!.tree_sha256);
    expect(armTree({ arms: installs, cells }, "after", OPUS)).not.toBe(installs.after!.tree_sha256);
    expect(armTree({ arms: installs, cells }, "before", OPUS)).toBe(installs.before!.tree_sha256);
    expect(armNamespaces(installs.after!)).toEqual(["gstack"]);
  });

  // Value: protects=a cell whose voice the policy cannot route for the Codex CLI refuses before any image or spend; fails_when=an Opus cell runs without its voice because the policy lacks gpt-6.1-sol; why_new=#88 /ship Step 11 (wiring cells through runOnHost); seam=armCells, codexOption; no_claim=none
  // A plan run (voice false) builds every cell without its voice, so a policy that cannot route one does not refuse it.
  test("a cell voice the policy cannot route refuses", () => {
    const stack = stackArms("claude");
    const { ["gpt-6.1-sol"]: _sol, ...models } = policy.policy.models;
    const without = { ...policy, policy: { ...policy.policy, models } } as LoadedPolicy;
    expect(() => armCells(stack.installs, [OPUS], without, temp("cells"))).toThrow(/^E_MODEL_POLICY: /);
    expect(() => armCells(stack.installs, [CHEAP], without, temp("cells"))).not.toThrow();
    const plan = armCells(stack.installs, [OPUS], without, temp("cells"), { voice: false });
    const voiced = armCells(stack.installs, [OPUS], policy, temp("cells"));
    for (const [arm, byModel] of Object.entries(plan)) {
      expect([byModel[OPUS]!.cell.voice, byModel[OPUS]!.codex, codexOption(without, byModel[OPUS]!)]).toEqual([null, null, null]);
      if (byModel[OPUS]!.gstack_config.codex_reviews) expect(byModel[OPUS]!.gstack_config.codex_reviews).toBe("disabled");
      expect(byModel[OPUS]!.tree_sha256).not.toBe(voiced[arm]![OPUS]!.tree_sha256);
    }
  });
});

describe("offering telemetry and zstd trial artifacts in runOnHost (keyless)", () => {
  test("wires resolverMode, arm-scoped offering and zstd artifacts into trial records, cells.ndjson, mirror and verdict, and busts cache on mode change", async () => {
    const calibrationOffering: unknown[] = [];
    const taskOfferingModes: Record<string, string | undefined> = {};
    const beforeIndex = {
      schema_version: 1 as const,
      arm: "before",
      skills: [{ slug: SKILL, description: "Greet the user cleanly with hello", keywords: ["hello", "greet"] }],
    };
    const treatmentIndex = {
      schema_version: 1 as const,
      arm: "after",
      skills: [{ slug: SKILL, description: "Greet the user cleanly with hello", keywords: ["hello", "greet"] }],
    };
    const controlIndex = {
      schema_version: 1 as const,
      arm: "none",
      skills: [{ slug: "neutral-style", description: "Neutral prose formatting", keywords: ["prose"] }],
    };
    const driverFactory = (o: Parameters<NonNullable<HostRig["driver"]>>[0]) => ({
      async run(_session: unknown, task: { id: string; prompt: string }) {
        if (task.prompt.includes("gstack-evals-sentinel") || task.prompt.includes("Run this shell command")) {
          calibrationOffering.push(o.offering ?? null);
          mkdirSync(o.out, { recursive: true });
          if (task.prompt.includes("gstack-evals-sentinel")) {
            const hasSkill = Boolean(o.skill?.sentinel);
            writeFileSync(join(o.out, "calls.json"), JSON.stringify({ calls: [] }));
            return { turns: [o.skill?.sentinel ?? NO_SKILL], termination: { kind: "completed" as const }, opened: hasSkill, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
          }
          const cmd = "echo " + NONCE + "-42";
          writeFileSync(join(o.out, "calls.json"), JSON.stringify({ calls: [{ tool: "Bash", input: { command: cmd }, ok: true }] }));
          return { turns: [NONCE + "-42"], termination: { kind: "completed" as const }, opened: false, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        }
        taskOfferingModes[o.offering?.arm ?? "unknown"] = o.offering?.mode;
        mkdirSync(o.out, { recursive: true });
        writeFileSync(join(o.out, "transcript.ndjson"), JSON.stringify({ type: "assistant", text: "HELLO " + "x".repeat(600) }) + "\n");
        let offering;
        if (o.offering) {
          const rec = new OfferingRecorder(o.offering, join(o.out, "offering.jsonl"));
          await rec.recordTurn(1, task.prompt);
          offering = rec.finalize(1);
        }
        return { turns: ["HELLO"], termination: { kind: "completed" as const }, opened: false, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null, ...(offering ? { offering } : {}) };
      },
    });
    const { run, root } = await runHost("claude", {
      extra: {
        resolverMode: "keyword",
        offering: {
          before: { index: beforeIndex },
          after: { index: treatmentIndex },
          none: { index: controlIndex, forbiddenSlugs: [SKILL] },
        },
        artifacts: { maxToolOutputBytes: 256, artifactMaxBytes: 64 * 1024 },
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: driverFactory }),
    });
    expect(run.calibrationFailures).toEqual([]);
    expect(calibrationOffering.every((x) => x === null)).toBe(true);
    expect(taskOfferingModes).toEqual({ before: "keyword", after: "keyword", none: "keyword" });
    expect(run.input.records).toHaveLength(3);
    for (const rec of run.input.records) {
      expect(rec.offering_summary).toEqual({
        turns_total: 1,
        turns_hook_fired: 1,
        turns_target_offered: rec.arm === "none" ? 0 : 1,
        hook_error_turns: 0,
      });
      expect(rec.artifacts?.artifact_bytes_raw).toBeGreaterThan(0);
      expect(rec.artifacts?.artifact_bytes_compressed).toBeGreaterThan(0);
      expect(rec.artifacts?.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);
      const hostDir = join(root, "out", "runs", MODELS.claude, rec.arm, "hello", "r1-t0", "host");
      expect(existsSync(join(hostDir, "transcript.ndjson"))).toBe(true);
      expect(existsSync(join(hostDir, "transcript.jsonl.zst"))).toBe(true);
      expect(existsSync(join(hostDir, "offering.jsonl.zst"))).toBe(true);
      expect(readArtifactText(join(hostDir, "transcript.jsonl.zst"))).toContain("truncated");
      const trialJson = JSON.parse(readFileSync(join(root, "out", "runs", MODELS.claude, rec.arm, "hello", "r1-t0", "trial.json"), "utf8"));
      expect(trialJson.record.offering_summary).toEqual(rec.offering_summary);
      expect(trialJson.record.artifacts).toEqual(rec.artifacts);
    }
    const journal = readJournal(join(root, "out"));
    expect(journal.size).toBe(3);
    for (const entry of journal.values()) {
      expect(entry.record.offering_summary).toBeDefined();
      expect(entry.record.artifacts).toBeDefined();
    }
    // Mirror keeps offering_summary counters and artifacts sizes/sha256 without leaking slugs or runs/ files.
    const mirror = join(root, "mirror");
    const decision = decide(run.input, DEFAULT_OPTIONS);
    const verdict = buildVerdict(run.input, decision, {
      verdict_id: "v-test", harness_version: "0.0.1", trials: 1,
      effective: { noise_floor: false, parallel: 2, timeout_s: 120, judge_model: null, isolation: "process", policy_sha256: policy.sha256, base: null, skill: SKILL, resolver_mode: "keyword", max_tool_output_bytes: 256, artifact_max_bytes: 64 * 1024 },
      harness: { host: "claude", host_version: "test", gstack_evals_version: "0.0.1", adapter_sha256: "test", image_digest: null, base: null },
      arm_trees: {}, lock: null, levels: null, spend: null, adjudication: { blinded: true, judge_model: null }, resumed_from: null, wall_s: 1, rig: null,
    }, DEFAULT_OPTIONS);
    writeFileSync(join(root, "out", "verdict.json"), JSON.stringify(verdict));
    expect(verdict.offering_summary).toEqual({ turns_total: 3, turns_hook_fired: 3, turns_target_offered: 2, hook_error_turns: 0 });
    expect(verdict.artifacts?.artifact_bytes_compressed).toBeGreaterThan(0);
    mirrorRun(join(root, "out"), mirror);
    expect(existsSync(join(mirror, "runs"))).toBe(false);
    const mirroredVerdict = JSON.parse(readFileSync(join(mirror, "verdict.json"), "utf8"));
    expect(mirroredVerdict.offering_summary).toEqual(verdict.offering_summary);
    expect(mirroredVerdict.artifacts).toEqual(verdict.artifacts);
    expect(readFileSync(join(mirror, "cells.ndjson"), "utf8")).not.toContain("neutral-style");

    // Changing resolverMode, per-arm offering config, OR artifact bounds on resume refuses with E_CACHE_STALE.
    const resumedMode = await runHost("claude", {
      root,
      extra: {
        resolverMode: "vector",
        offering: {
          before: { index: beforeIndex },
          after: { index: treatmentIndex },
          none: { index: controlIndex, forbiddenSlugs: [SKILL] },
        },
        artifacts: { maxToolOutputBytes: 256, artifactMaxBytes: 64 * 1024 },
        reuse: journal,
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: driverFactory }),
    });
    expect(resumedMode.run.stale.length).toBeGreaterThan(0);
    expect(resumedMode.run.stale[0]!.code).toBe("E_CACHE_STALE");
    expect(resumedMode.run.stale[0]!.message).toContain("resolver_mode");

    const resumedOffering = await runHost("claude", {
      root,
      extra: {
        resolverMode: "keyword",
        offering: {
          before: { index: beforeIndex, topK: 2 },
          after: { index: treatmentIndex, injectPrompt: false },
          none: { index: controlIndex, forbiddenSlugs: [SKILL] },
        },
        artifacts: { maxToolOutputBytes: 256, artifactMaxBytes: 64 * 1024 },
        reuse: journal,
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: driverFactory }),
    });
    expect(resumedOffering.run.stale.length).toBeGreaterThan(0);
    expect(resumedOffering.run.stale[0]!.message).toContain("offering");

    const resumedArtifacts = await runHost("claude", {
      root,
      extra: {
        resolverMode: "keyword",
        offering: {
          before: { index: beforeIndex },
          after: { index: treatmentIndex },
          none: { index: controlIndex, forbiddenSlugs: [SKILL] },
        },
        artifacts: { maxToolOutputBytes: 128, artifactMaxBytes: 32 * 1024 },
        reuse: journal,
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: driverFactory }),
    });
    expect(resumedArtifacts.run.stale.length).toBeGreaterThan(0);
    expect(resumedArtifacts.run.stale[0]!.message).toContain("artifacts");
  });

  test("runOnHost refuses vector/keyword/hybrid without an arm index or resolver, fails closed on masked control leaks, and always finalizes meters on error", async () => {
    const cleanBefore = { schema_version: 1 as const, arm: "before", skills: [{ slug: "neutral-a", description: "A" }] };
    const cleanAfter = { schema_version: 1 as const, arm: "after", skills: [{ slug: SKILL, description: "Target" }] };
    const poisonedControl = {
      schema_version: 1 as const,
      arm: "none",
      skills: [{ slug: SKILL, description: "Leaked treatment skill", keywords: ["hello"] }],
    };
    const driverFactory = (o: Parameters<NonNullable<HostRig["driver"]>>[0]) => ({
      async run(_session: unknown, task: { id: string; prompt: string }) {
        if (task.prompt.includes("gstack-evals-sentinel") || task.prompt.includes("Run this shell command")) {
          mkdirSync(o.out, { recursive: true });
          if (task.prompt.includes("gstack-evals-sentinel")) {
            const hasSkill = Boolean(o.skill?.sentinel);
            writeFileSync(join(o.out, "calls.json"), JSON.stringify({ calls: [] }));
            return { turns: [o.skill?.sentinel ?? NO_SKILL], termination: { kind: "completed" as const }, opened: hasSkill, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
          }
          const cmd = "echo " + NONCE + "-42";
          writeFileSync(join(o.out, "calls.json"), JSON.stringify({ calls: [{ tool: "Bash", input: { command: cmd }, ok: true }] }));
          return { turns: [NONCE + "-42"], termination: { kind: "completed" as const }, opened: false, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        }
        return { turns: ["HELLO"], termination: { kind: "completed" as const }, opened: false, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
      },
    });
    await expect(
      runHost("claude", {
        extra: { resolverMode: "vector" },
        rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: driverFactory }),
      }),
    ).rejects.toThrow("E_USAGE");

    await expect(
      runHost("claude", {
        extra: {
          resolverMode: "keyword",
          offering: {
            before: { index: cleanBefore },
            after: { index: cleanAfter },
            none: { index: poisonedControl, forbiddenSlugs: [SKILL] },
          },
        },
        rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: driverFactory }),
      }),
    ).rejects.toThrow(OfferingIsolationError);

    let boundCount = 0;
    let finalizedCount = 0;
    const throwingDriver = (o: Parameters<NonNullable<HostRig["driver"]>>[0]) => ({
      async run(_session: unknown, task: { id: string; prompt: string }) {
        if (task.prompt.includes("gstack-evals-sentinel") || task.prompt.includes("Run this shell command")) {
          return driverFactory(o).run(_session, task);
        }
        throw new OfferingIsolationError("mid-session resolver leak");
      },
    });
    await expect(
      runHost("claude", {
        extra: { resolverMode: "none" },
        rigOf: (h, arms) => {
          const baseRig = rig(h, "claude", arms);
          return {
            ...baseRig,
            driver: throwingDriver,
            async bind(req) {
              boundCount++;
              return baseRig.bind(req);
            },
            async finalize(id) {
              finalizedCount++;
              return baseRig.finalize(id);
            },
          };
        },
      }),
    ).rejects.toThrow(OfferingIsolationError);
    expect(boundCount).toBeGreaterThan(0);
    expect(finalizedCount).toBe(boundCount);
  });

  test("Pass 2 regressions: static resolverMode still constructs armOffering, callback resolvers/embedders require stable IDs, timeoutMs/embedId/resolverId bust cache, and path-backed index loads once", async () => {
    // 1. Explicit resolverMode: "static" without o.offering still passes armOffering to task sessions so offering.jsonl / offering_summary are recorded
    const staticRoot = temp("rh-static-offering");
    const seenStaticModes: Record<string, string | undefined> = {};
    const staticDriver = (o: Parameters<NonNullable<HostRig["driver"]>>[0]) => ({
      async run(_session: unknown, task: { id: string; prompt: string }) {
        if (task.prompt.includes("gstack-evals-sentinel") || task.prompt.includes("Run this shell command")) {
          mkdirSync(o.out, { recursive: true });
          if (task.prompt.includes("gstack-evals-sentinel")) {
            const hasSkill = Boolean(o.skill?.sentinel);
            writeFileSync(join(o.out, "calls.json"), JSON.stringify({ calls: [] }));
            return { turns: [o.skill?.sentinel ?? NO_SKILL], termination: { kind: "completed" as const }, opened: hasSkill, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
          }
          const cmd = "echo " + NONCE + "-42";
          writeFileSync(join(o.out, "calls.json"), JSON.stringify({ calls: [{ tool: "Bash", input: { command: cmd }, ok: true }] }));
          return { turns: [NONCE + "-42"], termination: { kind: "completed" as const }, opened: false, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        }
        seenStaticModes[o.offering?.arm ?? "missing"] = o.offering?.mode;
        const rec = o.offering ? new OfferingRecorder(o.offering, join(o.out, OFFERING_TELEMETRY_FILE)) : null;
        if (rec) await rec.recordTurn(1, task.prompt);
        return {
          turns: ["HELLO"],
          termination: { kind: "completed" as const },
          opened: false,
          files_read: [],
          asked: [],
          usage: null,
          cost_micros: null,
          agent_turns: 1,
          loaded_bytes: null,
          ...(rec ? { offering: rec.finalize(1) } : {}),
        };
      },
    });
    const staticRun = await runHost("claude", {
      root: staticRoot,
      extra: { resolverMode: "static" },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: staticDriver }),
    });
    expect(seenStaticModes).toEqual({ before: "static", after: "static", none: "static" });
    for (const rec of staticRun.run.input.records) {
      expect(rec.offering_summary).toEqual({ turns_total: 1, turns_hook_fired: 0, turns_target_offered: 0, hook_error_turns: 0 });
    }

    // 2. offering.resolver without resolverId and offering.embed without embedId are refused with E_USAGE
    const idxA = { schema_version: 1 as const, arm: "before", skills: [{ slug: "neutral-a", description: "A", embedding: [1, 0] }] };
    const idxB = { schema_version: 1 as const, arm: "after", skills: [{ slug: SKILL, description: "Target", embedding: [1, 0] }] };
    const idxC = { schema_version: 1 as const, arm: "none", skills: [{ slug: "neutral-c", description: "C", embedding: [0, 1] }] };
    await expect(
      runHost("claude", {
        extra: {
          resolverMode: "vector",
          offering: {
            before: { resolver: () => ({ offered_skills: [] }) },
            after: { index: idxB, embed: () => [1, 0], embedId: "e1" },
            none: { index: idxC, embed: () => [0, 1], embedId: "e1", forbiddenSlugs: [SKILL] },
          },
        },
        rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: staticDriver }),
      }),
    ).rejects.toThrow("E_USAGE");

    await expect(
      runHost("claude", {
        extra: {
          resolverMode: "vector",
          offering: {
            before: { index: idxA, embed: () => [1, 0] },
            after: { index: idxB, embed: () => [1, 0], embedId: "e1" },
            none: { index: idxC, embed: () => [0, 1], embedId: "e1", forbiddenSlugs: [SKILL] },
          },
        },
        rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: staticDriver }),
      }),
    ).rejects.toThrow("E_USAGE");

    // 3. Path-backed index is loaded once in runOnHost (passed as parsed LocalSkillIndex object), and timeoutMs / embedId / resolverId changes trigger E_CACHE_STALE
    const pathRoot = temp("rh-path-snap");
    const idxPathBefore = join(pathRoot, "before.json");
    const idxPathAfter = join(pathRoot, "after.json");
    const idxPathNone = join(pathRoot, "none.json");
    writeFileSync(idxPathBefore, JSON.stringify(idxA));
    writeFileSync(idxPathAfter, JSON.stringify(idxB));
    writeFileSync(idxPathNone, JSON.stringify(idxC));
    const seenIndexTypes: string[] = [];
    const snapDriver = (o: Parameters<NonNullable<HostRig["driver"]>>[0]) => ({
      async run(_session: unknown, task: { id: string; prompt: string }) {
        if (task.prompt.includes("gstack-evals-sentinel") || task.prompt.includes("Run this shell command")) {
          return staticDriver(o).run(_session, task);
        }
        seenIndexTypes.push(typeof o.offering?.index);
        return staticDriver(o).run(_session, task);
      },
    });
    await runHost("claude", {
      root: pathRoot,
      extra: {
        resolverMode: "vector",
        offering: {
          before: { index: idxPathBefore, embed: () => [1, 0], embedId: "embed-v1", timeoutMs: 250 },
          after: { index: idxPathAfter, embed: () => [1, 0], embedId: "embed-v1", timeoutMs: 250 },
          none: { index: idxPathNone, embed: () => [0, 1], embedId: "embed-v1", timeoutMs: 250, forbiddenSlugs: [SKILL] },
        },
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: snapDriver }),
    });
    expect(seenIndexTypes).toEqual(["object", "object", "object"]);
    const pathJournal = readJournal(join(pathRoot, "out"));

    const staleTimeout = await runHost("claude", {
      root: pathRoot,
      extra: {
        resolverMode: "vector",
        offering: {
          before: { index: idxPathBefore, embed: () => [1, 0], embedId: "embed-v1", timeoutMs: 1000 },
          after: { index: idxPathAfter, embed: () => [1, 0], embedId: "embed-v1", timeoutMs: 250 },
          none: { index: idxPathNone, embed: () => [0, 1], embedId: "embed-v1", timeoutMs: 250, forbiddenSlugs: [SKILL] },
        },
        reuse: pathJournal,
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: snapDriver }),
    });
    expect(staleTimeout.run.stale.length).toBeGreaterThan(0);
    expect(staleTimeout.run.stale[0]!.code).toBe("E_CACHE_STALE");

    const staleEmbed = await runHost("claude", {
      root: pathRoot,
      extra: {
        resolverMode: "vector",
        offering: {
          before: { index: idxPathBefore, embed: () => [1, 0], embedId: "embed-v2", timeoutMs: 250 },
          after: { index: idxPathAfter, embed: () => [1, 0], embedId: "embed-v1", timeoutMs: 250 },
          none: { index: idxPathNone, embed: () => [0, 1], embedId: "embed-v1", timeoutMs: 250, forbiddenSlugs: [SKILL] },
        },
        reuse: pathJournal,
      },
      rigOf: (h, arms) => ({ ...rig(h, "claude", arms), driver: snapDriver }),
    });
    expect(staleEmbed.run.stale.length).toBeGreaterThan(0);
    expect(staleEmbed.run.stale[0]!.code).toBe("E_CACHE_STALE");
  });
});

const DOCKER = process.env.GSTACK_EVALS_DOCKER === "1";

describe.skipIf(!DOCKER)("the Docker rig (Docker tier, GSTACK_EVALS_DOCKER=1)", () => {
  // Value: protects=the Docker rig's wiring for a real run: the arm image holds the skill where the host reads it and the calibration copy holds its sentinel, the lease opens and settles, the proxy container binds slots over its management socket, the evaluator's egress probe fails from the trial network, and the judge's one request leaves its container through the trial image's bun and reaches the proxy, which refuses a bearer that is not the slot's; fails_when=an arm lands at the wrong path, the calibration copy reaches the trial image, a slot cannot bind, or egress is open; why_new=U10 wires U9's Docker pieces into the real-host run; seam=dockerRig; no_claim=a model call, which needs a key
  test("arm images, lease, proxy slots and a closed egress path", async () => {
    const root = mkdtempSync(join(tmpdir(), "gse-dockerrig-"));
    const after = armDir(root, "after");
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(join(root, "tasks", "tasks.json"), "[]\n");
    const record = mkdtempSync(join(tmpdir(), "gse-record-"));
    recordApproval(record, { action: "init", item: "rig-test", cap_micros: 5_000_000, quotes: [{ words: "keyless Docker-tier test, no model call", by: "tests/adapters", source: "tests/adapters/run-host.test.ts" }], admission: "warn" });
    const call = { host: "claude", tasks: join(root, "tasks", "tasks.json"), arms: { arms: [{ name: "after", kind: "overlay", base: null, skill: SKILL, dir: after }, { name: "none", kind: "overlay", base: null, skill: SKILL, dir: null }], base: null, skill: null, notes: [] }, out: { path: join(root, "out"), rule: "test" }, ledger: { path: join(root, "ledger.sqlite"), rule: "test" }, record: { path: record, rule: "test" }, item: "rig-test", runId: "rig-run", spendCap: 1_000_000 } as unknown as Call;
    const built = buildTrialImage({ state: stateRoot() });
    expect(built.ok).toBe(true);
    const r = dockerRig(call, { env: process.env, skill: SKILL, nonce: NONCE, cap: 1_000_000 });
    try {
      expect(r.egress().open).toBe(false);
      const marks = sentinels(call.arms.arms, NONCE);
      const read = (arm: string, calibration: boolean) => {
        const work = join(root, "work-" + arm + String(calibration));
        mkdirSync(work, { recursive: true });
        const sandbox = r.sandbox(arm, calibration);
        const home = sandbox.homePath("");
        const s = sandbox.agent("t", { work, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home }, network: r.network });
        try {
          return s.exec("cat " + home + "/.claude/skills/demo/SKILL.md 2>&1; claude --version", 60_000).stdout;
        } finally {
          s.stop();
        }
      };
      expect(read("after", true)).toContain(marks.after!);
      expect(read("after", false)).toContain("# Demo after");
      expect(read("after", false)).not.toContain("gstack-evals-sentinel");
      expect(read("none", false)).toContain("No such file");
      expect(read("none", false)).toContain("(Claude Code)");
      const binding = await r.bind({ cell: { run_id: "rig-run", arm: "after", task: "t", model: MODELS.claude, trial: 0, attempt: 1 }, models: ["anthropic:" + MODELS.claude], allowance_micros: 100_000 });
      expect(binding.token.length).toBeGreaterThan(20);
      const judgeWork = join(root, "work-judge");
      mkdirSync(judgeWork, { recursive: true });
      const judge = judgeDriver({ provider: "anthropic", model: MODELS.claude, proxy: { baseUrl: r.baseUrl, slot: binding.slot, token: "gse_not_this_slots_bearer" } });
      const judgeBox = r.judgeSandbox();
      const js = judgeBox.agent("judge", { work: judgeWork, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: judgeBox.homePath(judgeWork), ...judge.env }, network: r.network });
      try {
        expect((await judge.run(js, { id: "judge", prompt: "Grade this." }, 60_000)).termination).toEqual({ kind: "missing", code: "E_SLOT_DENIED" });
      } finally {
        js.stop();
      }
      expect((await r.finalize(binding.meter_id)).micros).toBe(0);
    } finally {
      const closed = await r.close();
      expect(closed).toMatchObject({ committed: 0, unknown: 0 });
    }
  }, 600_000);

  // Value: protects=on both hosts, base, stack and placebo arm images built by the Docker rig's own path (the stack's installer in a builder container from the trial image, a shared base-layer image, the overlay, the calibration copy on top of the arm image) calibrate and run every trial in their containers against the fake upstream, and every arm image rebuilt with no build cache has the same digest; fails_when=an arm image misses its skill or links, gstack-skill-start fails in the container, a calibration copy is not built on its arm image, or a rebuild gives another digest; why_new=GST-272 done criteria (arms end to end in the Docker tier; the image for a base sha and overlay is byte-identical across two builds); seam=dockerInstaller, armImages, buildArmImage's reproducible build; no_claim=the proxy container and the egress lock, which the test above covers, so these sessions reach the harness's proxy over the host network
  test("base, stack and placebo arm images calibrate and run on both hosts, and rebuild byte-identically", async () => {
    expect(buildTrialImage({ state: stateRoot() }).ok).toBe(true);
    const pin = checkImagePin({ state: stateRoot() });
    if (!pin.ok) throw new Error(pin.message);
    const trial = pin.pin;
    const home = dockerSandbox({ trialImage: trial.tag }).homePath("");
    for (const host of ["claude", "codex"] as const) {
      const state = temp("docker-state");
      const stack = stackArms(host, () => dockerInstaller({ image: trial.tag, digest: trial.digest, docker: "docker", home }), state);
      const root = temp("docker-run");
      mkdirSync(join(root, "tasks"), { recursive: true });
      const build = (out: string, noCache: boolean) => armImages({ trialImage: trial.tag, home, installs: stack.installs, marks: sentinels(stack.arms, NONCE), tasksDir: join(root, "tasks"), state, docker: "docker", out: join(root, out), retain: noCache ? null : join(root, "retained"), noCache });
      const images = build("images", false);
      const rigOf = (h: Harness): HostRig => ({
        baseUrl: h.baseUrl, network: "host", imageDigest: trial.digest, recovery: null,
        bind: async (request) => h.proxy.bind(request),
        finalize: (meterId) => h.proxy.finalize(meterId),
        arms: Object.fromEntries(stack.installs.map((i) => [i.name, i])),
        sandbox: (arm, calibration) => dockerSandbox({ trialImage: trial.tag, armImage: images.get(arm + (calibration ? "#calibration" : ""))!, docker: "docker" }),
        judgeSandbox: () => dockerSandbox({ trialImage: trial.tag, docker: "docker" }),
        egress: () => ({ open: false, detail: "the host-network test rig" }),
        close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      });
      const { run } = await runHost(host, { root, interactive: host === "claude", stack, rigOf });
      expect(run.calibrationFailures).toEqual([]);
      expect(run.input.calibration[MODELS[host]]).toEqual({ skill: true, none: true, shell: true, config: true, usersim: host === "claude" ? true : null, egress: true });
      expect(run.input.records.map((r) => [r.arm, r.termination.kind])).toEqual([["before", "completed"], ["after", "completed"], ["none", "completed"], ["placebo", "completed"], ["bare", "completed"]]);
      const digests = (out: string) => (JSON.parse(readFileSync(join(root, out, "arms.json"), "utf8")) as { arms: { name: string; image: { digest: string }; calibration_image: { digest: string } }[] }).arms.map((a) => [a.name, a.image.digest, a.calibration_image.digest]);
      build("rebuilt", true);
      expect(digests("rebuilt")).toEqual(digests("images"));
      expect(readFileSync(join(root, "retained", "MANIFEST.jsonl"), "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(4);
    }
  }, 1_800_000);

  // Value: protects=the Docker rig deletes the install entries its run built when the run closes and when its start fails after the installs (here the lease refuses a cap above the item's), so a call leaves no installs behind; fails_when=an install entry, its log or its hold outlives close or a failed start; why_new=GST-361 (each Lane A call left about 3.6 GB under <state>/installs and U11's machine hit ENOSPC); seam=dockerRig's undo steps and close, releaseInstalls; no_claim=gstack's real setup (tests/arms/gstack-reinstall.test.ts) and other runs' holds (tests/arms/install.test.ts)
  test("the rig deletes the installs its run built on close and after a failed start", async () => {
    const env = process.env;
    const state = stateRoot(env);
    expect(buildTrialImage({ state }).ok).toBe(true);
    const root = temp("docker-clean");
    const after = armDir(root, "after");
    writeFileSync(join(after, "SKILL.md"), readFileSync(join(after, "SKILL.md"), "utf8") + "Built for " + root + "\n");
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(join(root, "tasks", "tasks.json"), "[]\n");
    const record = temp("docker-clean-record");
    recordApproval(record, { action: "init", item: "clean-test", cap_micros: 5_000_000, quotes: [{ words: "keyless Docker-tier test, no model call", by: "tests/adapters", source: "tests/adapters/run-host.test.ts" }], admission: "warn" });
    const call = (runId: string) => ({ host: "claude", tasks: join(root, "tasks", "tasks.json"), arms: { arms: [{ name: "after", kind: "overlay", base: null, skill: SKILL, dir: after }, { name: "none", kind: "overlay", base: null, skill: SKILL, dir: null }], base: null, skill: null, notes: [] }, out: { path: join(root, runId), rule: "test" }, ledger: { path: join(root, "ledger.sqlite"), rule: "test" }, record: { path: record, rule: "test" }, item: "clean-test", runId, spendCap: 1_000_000 }) as unknown as Call;
    const installs = () => (existsSync(join(state, "installs")) ? readdirSync(join(state, "installs")).sort() : []);
    const before = installs();
    let failed: unknown = null;
    try {
      dockerRig(call("failed-run"), { env, skill: SKILL, nonce: NONCE, cap: 10_000_000 });
    } catch (error) {
      failed = error;
    }
    expect((failed as { code?: string } | null)?.code).toBe("CAP_STOP");
    expect(installs()).toEqual(before);
    const r = dockerRig(call("closed-run"), { env, skill: SKILL, nonce: NONCE, cap: 1_000_000 });
    expect(installs().filter((n) => !before.includes(n)).length).toBeGreaterThan(1);
    await r.close();
    expect(installs()).toEqual(before);
  }, 600_000);
});

