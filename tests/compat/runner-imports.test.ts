import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BindRequest } from "../../src/runner/proxy/metering-proxy.ts";
import type { LeaseRequest } from "../../src/runner/ledger/ledger.ts";
import type { CallOutcome, CellAttempt, LedgerReply, Reservation, ReservationLedger, TrialRecord } from "../../src/types.ts";

// The compat gate for runners outside this repo that load these modules by path and call them in the shapes below.
// tests/fixtures/compat/base-exports.json lists every export the 19 modules had at its base commit, with its kind and,
// for a function, how many arguments it declares, and every flag with its kind, default and built state. A change here
// may add an export, a flag or an optional field; it may not remove, rename or reshape one. Each call below is written
// the way a caller wrote it before output caps, stages and the structured judge existed, and must run unchanged.

const ROOT = join(import.meta.dir, "../..");
const BASE = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/compat/base-exports.json"), "utf8")) as { base: string; exports: Record<string, Record<string, string>>; flags: { name: string; kind: string; default: unknown; built: boolean; env?: string; values?: string[] }[] };
const MODULES = [
  "src/skill-eval/cli/flags.ts", "src/skill-eval/cli/call.ts", "src/skill-eval/cli/preflight.ts", "src/skill-eval/cli/run-host.ts", "src/skill-eval/cli/dry-run.ts", "src/skill-eval/cli/skill-eval.ts", "src/skill-eval/cli/doctor.ts",
  "src/skill-eval/cli/policy.ts", "src/skill-eval/lock/contract-lines.ts", "src/skill-eval/contract/sidecar.ts", "src/errors/codes.ts", "src/trial/image.ts", "src/trial/sandbox.ts", "src/trial/proxy.ts", "src/runner/ledger/local.ts",
  "src/runner/ledger/ledger.ts", "src/runner/proxy/metering-proxy.ts", "src/rig/admission.ts", "src/adapters/calibration.ts",
];
/** How an outside runner loads a module: by its path under this repo's root. */
const load = (rel: string): Promise<Record<string, any>> => import(join(ROOT, rel));
const kind = (v: unknown): string => (typeof v === "function" ? "function:" + (v as Function).length : typeof v);

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "gse-compat-"));
  dirs.push(d);
  return d;
};

describe("the 19 modules an outside runner loads by path", () => {
  test("the fixture names exactly those 19", () => {
    expect(Object.keys(BASE.exports)).toEqual(MODULES);
    expect(BASE.base).toMatch(/^[0-9a-f]{40}$/);
  });

  test("each loads, and keeps every export it had at the base commit with its kind and arity", async () => {
    for (const rel of MODULES) {
      const mod = await load(rel);
      const now = Object.fromEntries(Object.keys(BASE.exports[rel]!).map((name) => [name, name in mod ? kind(mod[name]) : "missing"]));
      expect([rel, now]).toEqual([rel, BASE.exports[rel]!]);
    }
  });

  test("the names the runner destructures are there", async () => {
    const names: Record<string, string[]> = {
      "src/skill-eval/cli/flags.ts": ["parseFlags", "SKILL_EVAL_FLAGS"],
      "src/skill-eval/cli/call.ts": ["resolveCall", "effectiveLines"],
      "src/skill-eval/cli/preflight.ts": ["preflight", "diskReadings"],
      "src/skill-eval/cli/run-host.ts": ["hostReadiness"],
      "src/skill-eval/cli/dry-run.ts": ["plan", "planLines"],
      "src/skill-eval/cli/skill-eval.ts": ["runOnRealHost"],
      "src/skill-eval/cli/doctor.ts": ["doctorCommand"],
      "src/skill-eval/cli/policy.ts": ["loadPolicy"],
      "src/skill-eval/contract/sidecar.ts": ["isInteractive"],
      "src/errors/codes.ts": ["CODES"],
      "src/trial/image.ts": ["checkImagePin", "stateRoot"],
      "src/trial/sandbox.ts": ["dockerSandbox", "containerRunner"],
      "src/trial/proxy.ts": ["startProxyContainer", "recoverRun", "createTrialNetwork", "removeTrialNetwork"],
      "src/runner/ledger/local.ts": ["openLocalLedger"],
      "src/runner/ledger/ledger.ts": ["openLease", "settleLease"],
      "src/runner/proxy/metering-proxy.ts": ["ProxyControl"],
      "src/rig/admission.ts": ["rigAdmission"],
      "src/adapters/calibration.ts": ["sentinelFor", "withSentinel"],
    };
    for (const [rel, wanted] of Object.entries(names)) {
      const mod = await load(rel);
      expect([rel, wanted.filter((n) => mod[n] === undefined)]).toEqual([rel, []]);
    }
    expect(Object.keys(await load("src/skill-eval/lock/contract-lines.ts")).length).toBeGreaterThan(0);
  });
});

describe("flags", () => {
  test("every flag the base had keeps its name, kind, default, values, env name and built state", async () => {
    const { SKILL_EVAL_FLAGS } = await load("src/skill-eval/cli/flags.ts");
    const now = new Map<string, any>(SKILL_EVAL_FLAGS.map((f: any) => [f.name, f]));
    for (const was of BASE.flags) {
      const f = now.get(was.name);
      expect(f).toBeDefined();
      expect([was.name, { name: f.name, kind: f.kind, default: f.default, built: f.built, ...(f.env !== undefined ? { env: f.env } : {}), ...(f.values !== undefined ? { values: f.values } : {}) }]).toEqual([was.name, was]);
    }
  });

  test("every flag added since is optional: it has no required value and a call without it parses", async () => {
    const { SKILL_EVAL_FLAGS, parseFlags } = await load("src/skill-eval/cli/flags.ts");
    const base = new Set(BASE.flags.map((f) => f.name));
    const added = SKILL_EVAL_FLAGS.filter((f: any) => !base.has(f.name));
    expect(added.map((f: any) => f.name).sort()).toEqual(["--artifact-max-bytes", "--max-output-tokens", "--max-tool-output-bytes", "--resolver-mode", "--session-output-cap", "--stage"]);
    expect(added.filter((f: any) => f.required === true)).toEqual([]);
    // Every flag added since base is built and optional.
    expect(added.filter((f: any) => !f.built)).toEqual([]);
    const parsed = parseFlags(["--arms", "before=a,after=b,none", "--tasks", "t.json", "--host", "claude", "--model", "claude-opus-5-5"], SKILL_EVAL_FLAGS, {});
    expect(typeof parsed).toBe("object");
    for (const f of added) expect([f.name, parsed.values.has(f.name) && f.default === null]).toEqual([f.name, false]);
  });
});

describe("a call written before the caps, stages and structured judge", () => {
  async function legacyCall(model = "claude-opus-5-5") {
    const { parseFlags, SKILL_EVAL_FLAGS } = await load("src/skill-eval/cli/flags.ts");
    const { resolveCall } = await load("src/skill-eval/cli/call.ts");
    const skill = scratch();
    writeFileSync(join(skill, "SKILL.md"), "# demo\n\nNEVER guess.\n");
    const env = { GSTACK_EVALS_RUN_ID: "r" };
    const parsed = parseFlags(["--arms", "before=" + skill + ",after=" + skill + ",none", "--tasks", join(skill, "tasks.json"), "--host", "claude", "--model", model, "--out", join(skill, "out"), "--spend-cap", "300", "--item", "x"], SKILL_EVAL_FLAGS, env);
    const call = resolveCall(parsed, env, skill);
    if ("code" in call) throw new Error(call.code + " " + call.message);
    return call;
  }

  test("resolves with the fields the runner reads, and no cap, stage or reserved setting of its own", async () => {
    const call = await legacyCall();
    for (const field of ["arms", "tasks", "host", "models", "out", "ledger", "record", "item", "runId", "spendCap", "timeoutS", "parallel", "dryRun", "isolation", "usersimModel", "judgeModel", "calibrate", "resume"]) expect([field, field in call]).toEqual([field, true]);
    expect([call.out.path.endsWith("/out"), typeof call.record.path, typeof call.ledger.path, call.item, call.spendCap]).toEqual([true, "string", "string", "x", 300_000_000]);
    expect([call.maxOutputTokens, call.sessionOutputCap, call.stage, call.resolverMode, call.maxToolOutputBytes, call.artifactMaxBytes]).toEqual([null, null, null, "static", 262_144, null]);
    const { effectiveLines } = await load("src/skill-eval/cli/call.ts");
    const lines: string[] = effectiveLines(call);
    expect(lines.filter((l) => /^\s*(output cap|session cap|stage|resolver mode|max tool output|artifact max)\b/.test(l))).toEqual([]);
  });

  test("plans at the figures it planned at: an Opus session's worst case is unchanged", async () => {
    const call = await legacyCall();
    const { plan, planLines } = await load("src/skill-eval/cli/dry-run.ts");
    const lines: string[] = planLines(plan(call, [{ id: "a", judge: true, interactive: false, timeout_s: 600 }, { id: "b", judge: false, interactive: true, timeout_s: 600 }]), call.parallel);
    expect(lines.slice(0, 8)).toEqual([
      "matrix: 1 model x 4 arms (before, before2, after, none) x 2 tasks x 3 trials = 24 sessions",
      "worst case, each session at its allowance (the proxy refuses a call past it):",
      "  sessions claude-opus-5-5     24 x $7.04 = $168.96  (claude-opus-5-5: 1600k input + 32k output tokens at list price)",
      "  rerun stage claude-opus-5-5  24 x $7.04 = $168.96  (up to every task in every arm once more, if a task goes red in round 1)",
      "  calibration claude-opus-5-5  8 x $7.04 = $56.32  (one per arm, plus shell, config, egress, base and user-simulator checks)",
      "  judge gpt-6.3-astra          24 x $3.20 = $76.80  (gpt-6.3-astra: 200k input + 40k output tokens at list price, both rounds)",
      "  usersim gpt-6-luna           24 x $0.0105 = $0.252  (gpt-6-luna: 80k input + 5k output tokens at list price per interactive session, both rounds)",
      "  total                        $471.292",
    ]);
  });

  test("leases and settles a line item in the old shape: no stage, one lease, one close", async () => {
    const { openLocalLedger, LocalLedger } = await load("src/runner/ledger/local.ts");
    const { openLease, settleLease, recordApproval } = await load("src/runner/ledger/ledger.ts");
    const { rigAdmission } = await load("src/rig/admission.ts");
    expect(typeof openLocalLedger).toBe("function");
    const dir = scratch();
    const record = join(dir, "record");
    recordApproval(record, { action: "init", item: "compat-a", cap_micros: 10_000_000, quotes: [{ words: "(paraphrase) keyless test, no spend", by: "the owner", source: "tests/compat" }], admission: "warn" });
    const local = LocalLedger.open(join(dir, "machine.sqlite"));
    // The request an outside rig sends: exactly these four fields.
    const request: LeaseRequest = { item: "compat-a", run_id: "run-1", amount_micros: 4_000_000, requireAdmission: rigAdmission({ proof: "trial" }) };
    const lease = openLease(record, local, request);
    expect([typeof lease.lease_id, lease.lease_id.includes("+"), local.stages(lease.lease_id), local.stageBudget(lease.lease_id)]).toEqual(["string", false, [], null]);
    const close = settleLease(record, local, lease.lease_id);
    expect([close.spent_micros, close.unknown_calls]).toEqual([0, 0]);
    local.close();
  });

  test("binds a slot with no caps, and the slot is metered as before: no output_caps on its meter", async () => {
    const { MeteringProxy, ProxyControl } = await load("src/runner/proxy/metering-proxy.ts");
    expect(["bind", "finalize"].map((m) => typeof ProxyControl.prototype[m])).toEqual(["function", "function"]);
    class Ledger implements ReservationLedger {
      n = 0;
      async reserve(r: { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }): Promise<LedgerReply> {
        const reservation: Reservation = { reservation_id: "res_" + ++this.n, idempotency_key: r.idempotency_key, lease_id: r.lease_id, cell: r.cell, max_micros: r.max_micros, state: "reserved", spent_micros: null, usage: null };
        return { ok: true, reservation };
      }
      async settle(id: string, outcome: CallOutcome): Promise<LedgerReply> {
        return { ok: true, reservation: { reservation_id: id, idempotency_key: id, lease_id: "l1", cell: {} as CellAttempt, max_micros: 0, state: outcome.kind === "spent" ? "settled" : "unknown", spent_micros: outcome.kind === "spent" ? outcome.spent_micros : null, usage: null } };
      }
    }
    const dir = scratch();
    const sent: any[] = [];
    const proxy = new MeteringProxy({
      ledger: new Ledger(), leaseId: "l1", host: "127.0.0.1", managementSocket: join(dir, "m.sock"), managementToken: "management-token-0123456789abcdef", journal: join(dir, "journal.ndjson"), retry: { attempts: 1, elapsed_ms: 60_000 },
      env: { ANTHROPIC_API_KEY: "stub-anthropic" }, sleep: async () => {},
      fetch: async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return Response.json({ id: "msg", usage: { input_tokens: 10, output_tokens: 5 } });
      },
    });
    proxy.start();
    try {
      // The bind request as it was: a cell, its models and its allowance.
      const request: BindRequest = { cell: { run_id: "r1", arm: "after", task: "t1", model: "claude-opus-5-5", trial: 1, attempt: 1 }, models: ["anthropic:claude-opus-5-5"], allowance_micros: 50_000_000 };
      const b = proxy.bind(request);
      expect(Object.keys(b).sort()).toEqual(["meter_id", "slot", "token"]);
      const res = await fetch("http://127.0.0.1:" + proxy.port + "/" + b.slot + "/anthropic/v1/messages", { method: "POST", headers: { authorization: "Bearer " + b.token, "content-type": "application/json" }, body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 20_000, messages: [{ role: "user", content: "hi" }] }) });
      expect(res.status).toBe(200);
      await res.text();
      // No per-slot cap: the request's own max_tokens goes upstream as sent.
      expect(sent[0].max_tokens).toBe(20_000);
      const meter = await proxy.finalize(b.meter_id);
      expect([meter.output_caps, meter.requests, meter.micros > 0]).toEqual([undefined, 1, true]);
    } finally {
      proxy.stop();
    }
  });

  test("a trial record written before this change still types: every new field on it is optional", () => {
    const record: TrialRecord = { model: "m", arm: "after", task: "t", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["done"], opened: null, files_read: [], asked: [], usage: null, cost_micros: null, check: null, judge: null, agent_turns: 1, loaded_bytes: null, wall_ms: 1, metrics: {} };
    expect(["output_caps", "outcome_state", "judge_detail", "offering_summary", "artifacts"].filter((k) => k in record)).toEqual([]);
  });
});
