import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admissionPath, admit, REQUIRED_PROBES, rigAdmission, writeAdmission, type AdmitInput, type ProofKind } from "../../src/rig/admission.ts";
import { HELP, rigCli } from "../../src/rig/cli.ts";
import { sandboxHygieneProbe, workflowProbe } from "../../src/rig/rig-probes.ts";
import { openLease, reconcileLease, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { readItem, type LeaseFile } from "../../src/runner/ledger/record.ts";
import { failing, fakeGitHub, FP, fingerprint, git, greenProbes, greenTier, initItem, REPO, scratchRepo, type FakeRun } from "./helpers.ts";

const NOW = new Date("2026-11-02T12:00:00Z");
const MACHINE = "m-spender";
let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
  return "no error";
};
const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return "no error";
};

/** A scratch repo, a record with one required item, and admit and lease bound to them. */
function world(o: { proof?: ProofKind; admission?: "required" | "warn"; runs?: (r: ReturnType<typeof scratchRepo>) => FakeRun[] } = {}) {
  const proof = o.proof ?? "trial";
  const repo = scratchRepo();
  const record = mkdtempSync(join(tmpdir(), "gse-rig-record-"));
  dirs.push(repo.root, record);
  initItem(record, "u11-lanea", o.admission ?? "required");
  const runs = o.runs ? o.runs(repo) : [proof === "trial" ? { head_sha: repo.commit, tree: repo.tree, tier: greenTier(repo) } : { workflow: "ci.yml" as const, head_sha: repo.commit, tree: repo.tree }];
  const gh = fakeGitHub(runs);
  const input = (extra: Partial<AdmitInput> = {}): AdmitInput => ({ record, item: "u11-lanea", proof, prereg: repo.prereg, repo: REPO, machineId: MACHINE, gh, probes: () => greenProbes(proof), fingerprint: fingerprint(), root: repo.root, now: NOW, ...extra });
  const check = (extra: { now?: Date; fp?: typeof FP; proof?: ProofKind } = {}) => rigAdmission({ root: repo.root, now: () => extra.now ?? NOW, fingerprint: fingerprint(extra.fp), ...(extra.proof ? { proof: extra.proof } : {}) });
  const lease = (extra: { run?: string; machine?: string; now?: Date; fp?: typeof FP; proof?: ProofKind } = {}) => openLease(record, null, { item: "u11-lanea", run_id: extra.run ?? "run-1", machine_id: extra.machine ?? MACHINE, now: extra.now ?? NOW, requireAdmission: check(extra) });
  return { repo, record, gh, input, check, lease };
}

describe("rig admit (U20)", () => {
  test("a green trial admission is written once for the item's next slot, holds the machine, host and proof, and admits the lease", () => {
    const w = world();
    const r = admit(w.input());
    expect(r).toMatchObject({ written: true, path: join(w.record, "items", "u11-lanea", "admission-0001.json") });
    const a = JSON.parse(readFileSync(r.path, "utf8"));
    expect(a).toMatchObject({ schema: 1, kind: "admission", item: "u11-lanea", seq: 1, attempt: 1, run_id: null, machine_id: MACHINE, proof: "trial", repo: REPO, commit: w.repo.commit, tree: w.repo.tree, recipe_sha256: w.repo.recipe, host: FP, verdict: "green", problems: [], admitted_at: NOW.toISOString(), expires_at: "2026-11-03T12:00:00.000Z" });
    expect(a.checks).toEqual([expect.objectContaining({ workflow: "rig.yml", event: "push", conclusion: "success", tree: w.repo.tree, problems: [], tier: greenTier(w.repo) })]);
    expect(a.probes.map((p: { id: string }) => p.id)).toContain("r5.sockets");
    expect(admit(w.input())).toMatchObject({ written: false, path: r.path });
    expect(w.lease().line_item).toBe("u11-lanea");
  });

  test("a direct admission reads a green ci.yml push run at the tree and the replay probe", () => {
    const w = world({ proof: "direct" });
    const r = admit(w.input());
    expect(r.admission).toMatchObject({ verdict: "green", proof: "direct", recipe_sha256: null, checks: [expect.objectContaining({ workflow: "ci.yml", tier: null })] });
    expect(w.gh.asked.some((p) => p.includes("annotations"))).toBe(false);
    expect(w.lease({ proof: "direct" }).line_item).toBe("u11-lanea");
    expect(codeOf(() => world({ proof: "direct" }).lease({ proof: "trial" }))).toBe("E_RIG_UNPROVEN");
  });

  test("a missing record refuses a required lease with E_RIG_UNPROVEN and writes nothing; a warn item warns and leases", () => {
    const w = world();
    expect(messageOf(() => w.lease())).toContain("for slot 1;");
    expect(readItem(w.record, "u11-lanea").leases).toEqual([]);
    const warn = world({ admission: "warn" });
    const warnings: string[] = [];
    const lease = openLease(warn.record, null, { item: "u11-lanea", run_id: "run-1", machine_id: MACHINE, now: NOW, requireAdmission: warn.check(), warn: (code, m) => warnings.push(code + " " + m) });
    expect(lease.state).toBe("open");
    expect(warnings).toEqual([expect.stringMatching(/^RIG_UNPROVEN line item u11-lanea leased without admission: no admission record at .* for slot 1;/)]);
  });

  test("red proof writes a red record that refuses: a failing run, a red or skipped tier, the wrong tree or recipe, a pull request's ci.yml", () => {
    const cases: [string, Parameters<typeof world>[0], string][] = [
      ["failed run", { runs: (r) => [{ head_sha: r.commit, tree: r.tree, conclusion: "failure", tier: greenTier(r) }] }, "concluded failure"],
      ["red tier", { runs: (r) => [{ head_sha: r.commit, tree: r.tree, tier: { ...greenTier(r), verdict: "RED" } }] }, "tier summary of run 100 is RED"],
      ["no tier", { runs: (r) => [{ head_sha: r.commit, tree: r.tree, tier: null }] }, "has 0 gstack-evals-rig-tier annotations"],
      ["other tree", { runs: (r) => [{ head_sha: r.commit, tree: "f".repeat(40), tier: greenTier(r) }] }, "not this checkout's tree"],
      ["other recipe", { runs: (r) => [{ head_sha: r.commit, tree: r.tree, tier: { ...greenTier(r), recipe_sha256: "e".repeat(64) } }] }, "tested recipe eeeeeeeeeeee"],
      ["pull request ci", { proof: "direct", runs: (r) => [{ workflow: "ci.yml", event: "pull_request", head_sha: r.commit, tree: r.tree }] }, "no ci.yml run on push, workflow_dispatch"],
    ];
    for (const [name, o, why] of cases) {
      const w = world(o);
      if (name === "pull request ci") {
        expect([name, codeOf(() => admit(w.input()))]).toEqual([name, "E_RIG_PROOF"]);
        expect(messageOf(() => admit(w.input()))).toContain(why);
        continue;
      }
      const r = admit(w.input());
      expect([name, r.admission.verdict]).toEqual([name, "red"]);
      expect(codeOf(() => w.lease())).toBe("E_RIG_UNPROVEN");
      expect([name, messageOf(() => w.lease())]).toEqual([name, expect.stringContaining(why)]);
    }
  });

  test("open egress, a reachable management socket or a leaked key, seen by the probes, make a red record that refuses", () => {
    for (const id of ["r5.outside", "r5.sockets", "r5.keys", "r6.canary"]) {
      const w = world();
      expect(admit(w.input({ probes: () => failing(greenProbes("trial"), id) })).admission.verdict).toBe("red");
      expect(messageOf(() => w.lease())).toContain("probe " + id + " failed");
    }
    const w = world();
    expect(admit(w.input({ probes: () => greenProbes("trial").filter((p) => p.id !== "r5.gateway") })).admission.verdict).toBe("red");
    expect(messageOf(() => w.lease())).toContain("probe r5.gateway is missing");
  });

  test("a stale record refuses: the tree, the recipe or the host changed, or a day passed", () => {
    const w = world();
    admit(w.input());
    expect(messageOf(() => w.lease({ now: new Date(NOW.getTime() + 25 * 3600_000) }))).toContain("is stale: admitted at");
    expect(messageOf(() => w.lease({ fp: { ...FP, kernel: "6.1.0-other" } }))).toContain("this host changed since admission (kernel)");
    writeFileSync(join(w.repo.root, "src", "adapters", "index.ts"), "export const changed = 1;\n");
    expect(messageOf(() => w.lease())).toMatch(/is stale: it proves tree \w{12}, and this checkout runs tree \w{12} \(uncommitted changes included\)/);
    git(w.repo.root, "commit", "-qam", "change the adapters");
    expect(messageOf(() => w.lease())).toContain("is stale: it proves tree");
    const recipe = world();
    admit(recipe.input());
    writeFileSync(join(recipe.repo.root, "docker", "host-cli.json"), JSON.stringify({ claude: "2.1.999", codex: "0.166.0" }) + "\n");
    expect(messageOf(() => recipe.lease())).toContain("is stale");
  });

  test("a replaced machine refuses, and a new lease on a new machine after a reconcile writes its own record", () => {
    const w = world();
    admit(w.input());
    expect(messageOf(() => w.lease({ machine: "m-replacement" }))).toContain("was admitted on machine m-spender, not m-replacement");
    const first = w.lease();
    expect(codeOf(() => admit(w.input({ machineId: "m-new" })))).toBe("E_LEASE_UNSETTLED");
    reconcileLease(w.record, { lease_id: first.lease_id, spent_micros: 0, quotes: [{ words: "settle the lost machine's lease at $0", by: "owner", source: "usage export" }], source: w.repo.prereg, now: new Date(NOW.getTime() + 25 * 3600_000) });
    const later = new Date(NOW.getTime() + 26 * 3600_000);
    expect(messageOf(() => w.lease({ machine: "m-new", now: later }))).toContain("for slot 2;");
    const second = admit(w.input({ machineId: "m-new", now: later }));
    expect(second.path).toBe(join(w.record, "items", "u11-lanea", "admission-0002.json"));
    expect(second.admission).toMatchObject({ seq: 2, run_id: "run-1", machine_id: "m-new", verdict: "green" });
    expect(messageOf(() => w.lease({ machine: "m-new", now: later, run: "run-2" }))).toContain("so run run-2 cannot spend from it");
    expect(w.lease({ machine: "m-new", now: later }).machine_id).toBe("m-new");
  });

  test("records are write-once; a later attempt sits beside a red one and decides", () => {
    const w = world();
    const red = admit(w.input({ probes: () => failing(greenProbes("trial"), "r5.dns") }));
    expect(codeOf(() => writeAdmission(w.record, red.admission))).toBe("E_LEDGER_RECORD");
    expect(codeOf(() => w.lease())).toBe("E_RIG_UNPROVEN");
    const green = admit(w.input());
    expect(green.path).toBe(admissionPath(w.record, "u11-lanea", 1, 2));
    expect(readdirSync(join(w.record, "items", "u11-lanea")).filter((f) => f.startsWith("admission")).sort()).toEqual(["admission-0001.2.json", "admission-0001.json"]);
    expect(JSON.parse(readFileSync(red.path, "utf8")).verdict).toBe("red");
    expect(w.lease().state).toBe("open");
  });

  test("a pull request's rig.yml run never admits, even with the right path, repo, tree, conclusion and a green tier", () => {
    const forged = (r: ReturnType<typeof scratchRepo>): FakeRun[] => [{ id: 700, event: "pull_request", head_sha: r.commit, tree: r.tree, tier: greenTier(r) }];
    const w = world({ runs: forged });
    expect(codeOf(() => admit(w.input()))).toBe("E_RIG_PROOF");
    expect(messageOf(() => admit(w.input()))).toContain("no rig.yml run on push, workflow_dispatch");
    const named = admit(w.input({ checkRun: 700 }));
    expect(named.admission.verdict).toBe("red");
    expect(messageOf(() => w.lease())).toContain("rig.yml run 700 ran on pull_request; it proves a tree only on push, workflow_dispatch");
    const beside = world({ runs: (r) => [...forged(r), { id: 701, event: "push", head_sha: r.commit, tree: r.tree, conclusion: "failure", tier: greenTier(r) }] });
    expect(admit(beside.input()).admission.checks[0]).toMatchObject({ run_id: 701, conclusion: "failure" });
    expect(codeOf(() => beside.lease())).toBe("E_RIG_UNPROVEN");
  });

  test("an older green record copied past a newer red one, or under a name admit never writes, does not admit", () => {
    const w = world();
    const green = admit(w.input());
    expect(w.lease({ run: "run-1" }).state).toBe("open");
    const v = world();
    const first = admit(v.input());
    const red = admit(v.input({ probes: () => failing(greenProbes("trial"), "r5.dns"), now: new Date(NOW.getTime() + 25 * 3600_000) }));
    expect(red.admission).toMatchObject({ attempt: 2, verdict: "red" });
    const dir = join(v.record, "items", "u11-lanea");
    for (const name of ["admission-0001.1.json", "admission-0001.03.json", "admission-0001.99999999999999999999.json"]) writeFileSync(join(dir, name), readFileSync(first.path));
    expect(messageOf(() => v.lease())).toContain(red.path + " is red: its verdict is red; probe r5.dns failed");
    writeFileSync(join(dir, "admission-0001.3.json"), readFileSync(first.path));
    expect(messageOf(() => v.lease())).toContain("admission-0001.3.json does not parse as one for line item u11-lanea, slot 1");
    expect(green.admission.attempt).toBe(1);
  });

  test("a record the check cannot read refuses a required lease and warns on a warn item instead of throwing", () => {
    for (const admission of ["required", "warn"] as const) {
      const w = world({ admission });
      mkdirSync(admissionPath(w.record, "u11-lanea", 1, 1), { recursive: true });
      const warnings: string[] = [];
      const lease = () => openLease(w.record, null, { item: "u11-lanea", run_id: "run-1", machine_id: MACHINE, now: NOW, requireAdmission: w.check(), warn: (code, m) => warnings.push(code + " " + m) });
      if (admission === "required") expect(messageOf(lease)).toMatch(/^line item u11-lanea requires admission: checking the admission record .* failed: /);
      else {
        expect(lease().state).toBe("open");
        expect(warnings).toEqual([expect.stringContaining("failed: ")]);
      }
    }
    const v = world();
    const r = admit(v.input());
    const a = JSON.parse(readFileSync(r.path, "utf8"));
    rmSync(r.path);
    writeFileSync(r.path, JSON.stringify({ ...a, checks: [null] }));
    expect(codeOf(() => v.lease())).toBe("E_RIG_UNPROVEN");
  });

  test("a record that does not parse, names another run or another proof set refuses", () => {
    const w = world();
    const r = admit(w.input({ runId: "run-9" }));
    expect(r.admission.run_id).toBe("run-9");
    expect(messageOf(() => w.lease())).toContain("admits run run-9, not run-1");
    expect(messageOf(() => w.lease({ run: "run-9", proof: "direct" }))).toContain("holds the trial proof set, and this entry point needs the direct one");
    const v = world();
    writeFileSync(admissionPath(v.record, "u11-lanea", 1, 1), "{ not json");
    expect(messageOf(() => v.lease())).toContain("does not parse as one");
  });

  test("admit refuses to prove a dirty checkout, a run that is missing or still going, and an item with no cap or an open lease", () => {
    const w = world();
    writeFileSync(join(w.repo.root, "new.txt"), "x\n");
    expect(messageOf(() => admit(w.input()))).toContain("this checkout has uncommitted changes");
    rmSync(join(w.repo.root, "new.txt"));
    const none = world({ runs: () => [] });
    expect(messageOf(() => admit(none.input()))).toContain("gh workflow run rig.yml");
    const going = world({ runs: (r) => [{ head_sha: r.commit, tree: r.tree, status: "in_progress", conclusion: null }] });
    expect(messageOf(() => admit(going.input()))).toContain("still running");
    expect(codeOf(() => admit(w.input({ item: "nothing-here" })))).toBe("E_LEDGER_MISSING");
    expect(existsSync(join(w.record, "items", "u11-lanea", "admission-0001.json"))).toBe(false);
  });

  test("the admission bit is fixed at init", () => {
    const w = world();
    expect(codeOf(() => recordApproval(w.record, { action: "raise", item: "u11-lanea", cap_micros: 30_000_000, quotes: [{ words: "more", by: "owner", source: "s" }], admission: "warn" }))).toBe("E_USAGE");
    expect(codeOf(() => recordApproval(w.record, { action: "init", item: "u11-lanea", cap_micros: 20_000_000, quotes: [{ words: "keyless rig test, no spend", by: "tests/rig", source: "tests/rig/helpers.ts" }], admission: "warn" }))).not.toBe("no error");
    expect(readItem(w.record, "u11-lanea").admission).toBe("required");
  });

  test("a lease beside a held one takes the held lease's green record, checked the same way, since rig admit waits while it is open", () => {
    const w = world();
    admit(w.input());
    const held = openLease(w.record, null, { item: "u11-lanea", run_id: "run-1", machine_id: MACHINE, now: NOW, amount_micros: 1_000_000, requireAdmission: w.check() });
    const beside = (machine: string) => openLease(w.record, null, { item: "u11-lanea", run_id: "run-1", machine_id: machine, now: NOW, amount_micros: 1_000_000, beside: held.lease_id, requireAdmission: w.check() });
    expect(codeOf(() => admit(w.input()))).toBe("E_LEASE_UNSETTLED");
    expect(messageOf(() => beside("m-other"))).toContain("was admitted on machine " + MACHINE);
    expect(beside(MACHINE).line_item).toBe("u11-lanea");
  });

  test("a lease beside a held one whose admission records cannot be read is unproven, not an uncaught throw", () => {
    const record = mkdtempSync(join(tmpdir(), "gse-rig-record-"));
    dirs.push(record);
    mkdirSync(join(record, "items"));
    writeFileSync(join(record, "items", "u11-lanea"), "a file where the item's directory belongs");
    const lease = { kind: "lease", item: "u11-lanea", seq: 2, lease_id: "u11-lanea.0002.abcdef", run_id: "run-1", machine_id: MACHINE, beside: "u11-lanea.0001.abcdef", reserved_micros: 1, expires_at: NOW.toISOString(), created_at: NOW.toISOString() } as unknown as LeaseFile;
    expect(rigAdmission({ now: () => NOW })(record, lease)).toStartWith("checking the admission record for line item u11-lanea failed: ");
  });

  test("R6: no workflow reads a secret or names a sealed key", () => {
    expect(workflowProbe()).toMatchObject({ id: "r6.workflows", pass: true });
    const root = mkdtempSync(join(tmpdir(), "gse-wf-"));
    dirs.push(root);
    const dir = join(root, ".github", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bad.yml"), "env:\n  K: ${{ secrets.SEALED_STORE_KEY }}\n");
    expect(workflowProbe(root)).toMatchObject({ pass: false, detail: expect.stringContaining("bad.yml reads secrets.") });
  });

  test("R6: trial admission requires r6.sandbox-hygiene and refuses missing or failing sandbox hygiene probes", () => {
    expect(REQUIRED_PROBES.trial).toContain("r6.sandbox-hygiene");
    const liveProbe = sandboxHygieneProbe();
    expect(liveProbe).toMatchObject({ id: "r6.sandbox-hygiene", requirement: "R6", pass: true });

    const missing = world();
    expect(admit(missing.input({ probes: () => greenProbes("trial").filter((p) => p.id !== "r6.sandbox-hygiene") })).admission.verdict).toBe("red");
    expect(codeOf(() => missing.lease())).toBe("E_RIG_UNPROVEN");
    expect(messageOf(() => missing.lease())).toContain("probe r6.sandbox-hygiene is missing");

    const failed = world();
    expect(admit(failed.input({ probes: () => failing(greenProbes("trial"), "r6.sandbox-hygiene") })).admission.verdict).toBe("red");
    expect(codeOf(() => failed.lease())).toBe("E_RIG_UNPROVEN");
    expect(messageOf(() => failed.lease())).toContain("probe r6.sandbox-hygiene failed");

    const passing = world();
    const withRealProbe = greenProbes("trial").map((p) => (p.id === "r6.sandbox-hygiene" ? liveProbe : p));
    expect(admit(passing.input({ probes: () => withRealProbe })).admission.verdict).toBe("green");
    expect(passing.lease().line_item).toBe("u11-lanea");
  }, 30_000);
});

test("rig with no command prints its help and exits 2, and an unknown command is E_USAGE", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  expect(await rigCli([], io)).toBe(2);
  expect(out).toEqual([HELP]);
  expect(await rigCli(["nope"], io)).toBe(2);
  expect(err.join("\n").split("\n").every((line) => line.startsWith("E_USAGE "))).toBe(true);
});
