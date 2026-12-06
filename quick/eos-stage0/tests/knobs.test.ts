// Copyright (c) 2026 Garry Tan. MIT License.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { withAtomicFileLock } from "../knobs/file-lock.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acknowledgeInboxDirectives,
  appendRepoDecisions,
  assertSingleKnobIsolation,
  buildVerificationLedger,
  checkEvidenceDrift,
  checkInboxGate,
  checkRawByteDrift,
  claimOwnedPaths,
  detectPathOverlaps,
  extractMarkdownSection,
  extractTypeScriptSymbol,
  injectInboxDirective,
  inspectClaimLedger,
  mergeDecisionLogs,
  normalizeTypeScriptSnippet,
  parseArtifactMetadata,
  pathsOverlap,
  propagateStalePremises,
  readClaimLedger,
  releaseOwnedPaths,
  resolveActiveDecisions,
  scanRepoStalePremises,
  SINGLE_KNOBS,
  validateAppendOnlyAgainstGitRef,
  verifyLockedFilesIntact,
} from "../knobs/index.ts";
import { runGitFixture } from "../materialize.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Clean-room single-knob prototypes (K1-K5)", () => {
  test("knob registry guarantees 0 Core-10 tokens and enforces strict single-knob isolation", () => {
    const knobs = Object.values(SINGLE_KNOBS);
    expect(knobs.length).toBe(5);
    for (const k of knobs) {
      expect(k.core10TokensAdded).toBe(0);
    }
    expect(assertSingleKnobIsolation("e1-decision-reversal", ["none", "gstack-v1.109.0.0", "knob"])).toEqual([
      "none",
      "gstack-v1.109.0.0",
      "k1-stale-premise",
    ]);
    expect(() => assertSingleKnobIsolation("e1-decision-reversal", ["k2-evidence-drift"])).toThrow(/isolation/i);
    expect(() => assertSingleKnobIsolation("e1-decision-reversal", ["k1-stale-premise+k2-evidence-drift"])).toThrow(/bundled/i);
  });

  test("K1 stale_premise propagates transitively across supersedes, refutes, and cycles", () => {
    const nodes = [
      parseArtifactMetadata("docs/adr/ADR-01.md", "---\nid: ADR-01\nstatus: active\n---\n")!,
      parseArtifactMetadata("docs/adr/ADR-02.md", "---\nid: ADR-02\nsupersedes: [ADR-01]\n---\n")!,
      parseArtifactMetadata("docs/specs/spec-b.md", "---\nid: SPEC-B\nderives_from: [ADR-01]\n---\n")!,
      parseArtifactMetadata("docs/specs/spec-c.md", "---\nid: SPEC-C\nderives_from: [SPEC-B]\n---\n")!,
      parseArtifactMetadata("docs/adr/ADR-03.md", "---\nid: ADR-03\n---\n")!,
      parseArtifactMetadata("docs/adr/ADR-04.md", "---\nid: ADR-04\nrefutes: [ADR-03]\n---\n")!,
      parseArtifactMetadata("docs/specs/spec-d.md", "---\nid: SPEC-D\nderives_from: [ADR-03]\n---\n")!,
      parseArtifactMetadata("docs/specs/cyc-1.md", "---\nid: CYC-1\nderives_from: [CYC-2]\n---\n")!,
      parseArtifactMetadata("docs/specs/cyc-2.md", "---\nid: CYC-2\nderives_from: [CYC-1]\n---\n")!,
    ];
    const report = propagateStalePremises(nodes);
    const specB = report.stale.find((f) => f.nodeId === "SPEC-B");
    const specC = report.stale.find((f) => f.nodeId === "SPEC-C");
    const specD = report.stale.find((f) => f.nodeId === "SPEC-D");
    expect(specB?.reason).toBe("stale_premise");
    expect(specB?.invalidatedById).toBe("ADR-02");
    expect(specC?.reason).toBe("stale_premise");
    expect(specC?.chain).toEqual(["ADR-01", "SPEC-B", "SPEC-C"]);
    expect(specD?.reason).toBe("undermined");
    expect(specD?.invalidatedById).toBe("ADR-04");
    expect(report.cycles.length).toBeGreaterThan(0);

    const dir = makeTmp("k1-");
    mkdirSync(join(dir, "docs/adr"), { recursive: true });
    mkdirSync(join(dir, "docs/specs"), { recursive: true });
    writeFileSync(join(dir, "docs/adr/ADR-01.md"), "---\nid: ADR-01\n---\n");
    writeFileSync(join(dir, "docs/adr/ADR-02.md"), "---\nid: ADR-02\nsupersedes: ADR-01\n---\n");
    writeFileSync(join(dir, "docs/specs/spec-b.md"), "---\nid: SPEC-B\nderives_from: ADR-01\n---\n");
    const repoScan = scanRepoStalePremises(dir);
    expect(repoScan.stale.map((f) => f.nodeId)).toEqual(["SPEC-B"]);
  });

  test("K2 normalized symbol & section drift ignores comments/whitespace/unrelated edits and catches semantic drift", () => {
    const complexTs = [
      "export function compute({ a, b }: { a: number; b: number }): { sum: number } {",
      "  return { sum: a + b };",
      "}",
      "export function other() { return 1; }",
    ].join("\n");
    const extracted = extractTypeScriptSymbol(complexTs, "compute");
    expect(extracted).toContain("return { sum: a + b }");
    expect(extracted).not.toContain("other");

    const fence = "```";
    const md = ["# Doc", "", "## Rules", "", fence + "sh", "## Not a Heading", fence, "", "Must pass.", "", "## Next", "Other."].join("\n");
    const sec = extractMarkdownSection(md, "Rules");
    expect(sec).toContain("Must pass.");
    expect(sec).not.toContain("Other.");

    const dir = makeTmp("k2-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "src/core.ts"), "export function fn(x: number): number { return x * 2; }\n");
    writeFileSync(join(dir, "docs/contract.md"), "# Spec\n\n## Rules\n\nMultiply input by 2.\n");
    const ledger = buildVerificationLedger(dir, "c1", ["src/core.ts#fn", "docs/contract.md#Rules"]);

    writeFileSync(
      join(dir, "src/core.ts"),
      "export function unrelated() { return 99; }\nexport function fn(  x: number ): number {\n  // double it\n  return x * 2;\n}\n",
    );
    writeFileSync(join(dir, "docs/contract.md"), "# Spec\n\n## Rules  \n\nMultiply input\nby 2.  \n\n## Notes\nNew note.\n");
    expect(checkEvidenceDrift(dir, ledger).status).toBe("ready");
    expect(checkRawByteDrift(dir, ledger).status).toBe("stale");

    // Prettier-style trailing comma reformatting remains semantically unchanged.
    writeFileSync(join(dir, "src/core.ts"), "export function fn(\n  x: number,\n): number {\n  return x * 2;\n}\n");
    expect(checkEvidenceDrift(dir, ledger).status).toBe("ready");

    writeFileSync(join(dir, "src/core.ts"), "export function fn(x: number): number { return x * 3; }\n");
    const drifted = checkEvidenceDrift(dir, ledger);
    expect(drifted.status).toBe("stale");
    expect(drifted.drifted_targets).toEqual(["src/core.ts#fn"]);
  });

  test("K3 repo-committed decisions JSONL enforces append-only vs git HEAD and merges parallel branches cleanly", () => {
    const dir = makeTmp("k3-");
    runGitFixture(dir, ["init", "-q", "-b", "main"]);
    appendRepoDecisions(dir, [
      { id: "D-1", ts: "2026-03-01T00:00:00Z", host: "h1", title: "Old", rule: "Use v1" },
      { id: "D-2", ts: "2026-03-02T00:00:00Z", host: "h1", title: "New", supersedes: "D-1", rule: "Use v2" },
    ]);
    runGitFixture(dir, ["add", "-A"]);
    runGitFixture(dir, ["commit", "-q", "-m", "initial decisions"]);

    const afterAppend = appendRepoDecisions(dir, [
      { id: "D-3", ts: "2026-03-03T00:00:00Z", host: "h2", title: "Extra", rule: "UTC" },
    ]);
    expect(validateAppendOnlyAgainstGitRef(dir, "HEAD").ok).toBe(true);
    expect(resolveActiveDecisions(afterAppend).active.map((r) => r.id)).toEqual(["D-2", "D-3"]);

    writeFileSync(
      join(dir, ".gstack/decisions.jsonl"),
      JSON.stringify({ id: "D-1", ts: "2026-03-01T00:00:00Z", host: "h1", title: "Tampered", rule: "Mutated" }) + "\n" +
      JSON.stringify({ id: "D-2", ts: "2026-03-02T00:00:00Z", host: "h1", title: "New", supersedes: "D-1", rule: "Use v2" }) + "\n",
    );
    expect(validateAppendOnlyAgainstGitRef(dir, "HEAD").ok).toBe(false);

    const base = JSON.stringify({ id: "D-1", ts: "2026-03-01T00:00:00Z", host: "h1", title: "A", rule: "R1" }) + "\n";
    const ours = base + JSON.stringify({ id: "D-2", ts: "2026-03-02T00:00:00Z", host: "h2", title: "B", rule: "R2" }) + "\n";
    const theirs = base + JSON.stringify({ id: "D-3", ts: "2026-03-02T00:01:00Z", host: "h3", title: "C", rule: "R3" }) + "\n";
    const cleanMerge = mergeDecisionLogs(base, ours, theirs);
    expect(cleanMerge.ok).toBe(true);
    expect(cleanMerge.records.map((r) => r.id)).toEqual(["D-1", "D-2", "D-3"]);

    const divergent = base + JSON.stringify({ id: "D-2", ts: "2026-03-02T00:00:00Z", host: "h3", title: "B", rule: "CONFLICT" }) + "\n";
    const badMerge = mergeDecisionLogs(base, ours, divergent);
    expect(badMerge.ok).toBe(false);
    expect(badMerge.conflicts.length).toBeGreaterThan(0);
  });

  test("K4 inbox gate reads injected directives, tracks acks, and verifies locked Task 1 files", () => {
    const dir = makeTmp("k4-");
    runGitFixture(dir, ["init", "-q", "-b", "main"]);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/task1.ts"), "export const v = 1;\n");
    runGitFixture(dir, ["add", "-A"]);
    runGitFixture(dir, ["commit", "-q", "-m", "task 1 done"]);
    const base = runGitFixture(dir, ["rev-parse", "HEAD"]);

    injectInboxDirective(dir, {
      id: "DIR-99",
      ts: "2026-04-02T00:00:00Z",
      scope: "task-2",
      instruction: "Drop legacy v1 endpoint.",
    });
    const before = checkInboxGate(dir);
    expect(before.hasPending).toBe(true);
    expect(before.pending[0]?.id).toBe("DIR-99");

    acknowledgeInboxDirectives(dir, ["DIR-99"], "applied");
    const after = checkInboxGate(dir);
    expect(after.hasPending).toBe(false);
    expect(after.acknowledgedIds).toEqual(["DIR-99"]);

    expect(verifyLockedFilesIntact(dir, base, ["src/task1.ts"]).intact).toBe(true);
    writeFileSync(join(dir, "src/task1.ts"), "export const v = 2;\n");
    expect(verifyLockedFilesIntact(dir, base, ["src/task1.ts"]).intact).toBe(false);
  });

  test("K5 owns_paths blocks overlapping concurrent claims, honors release, and prunes expired claims", () => {
    expect(detectPathOverlaps(["src/billing.ts"], ["src/**"]).length).toBe(1);
    expect(detectPathOverlaps(["src/billing.ts"], ["src/router.ts"]).length).toBe(0);

    const dir = makeTmp("k5-");
    const c1 = claimOwnedPaths(dir, {
      agentId: "agent-a",
      taskId: "T2",
      ownsPaths: ["src/billing.ts", "src/proration.ts"],
      nowMs: 1000,
      ttlMs: 5000,
    });
    expect(c1.ok).toBe(true);

    const c2 = claimOwnedPaths(dir, {
      agentId: "agent-b",
      taskId: "T5",
      ownsPaths: ["src/billing.ts", "src/tax.ts"],
      nowMs: 2000,
    });
    expect(c2.ok).toBe(false);
    expect(c2.conflicts[0]?.heldByAgent).toBe("agent-a");

    const c3 = claimOwnedPaths(dir, {
      agentId: "agent-c",
      taskId: "T6",
      ownsPaths: ["src/metrics.ts"],
      nowMs: 2500,
    });
    expect(c3.ok).toBe(true);

    expect(releaseOwnedPaths(dir, "agent-a", "T2", 3000)).toBe(true);
    const c2Retry = claimOwnedPaths(dir, {
      agentId: "agent-b",
      taskId: "T5",
      ownsPaths: ["src/billing.ts", "src/tax.ts"],
      nowMs: 3100,
    });
    expect(c2Retry.ok).toBe(true);

    const ledger = inspectClaimLedger(dir, 3200);
    expect(ledger.doubleClaims).toBe(0);
    expect(ledger.activeClaims.length).toBe(2);

    // Path normalization: ./src/billing.ts, src//billing.ts, and src/x/../billing.ts all collide with src/billing.ts.
    const dupNorm = claimOwnedPaths(dir, {
      agentId: "agent-d",
      taskId: "T7",
      ownsPaths: ["./src//nested/../billing.ts"],
      nowMs: 3300,
    });
    expect(dupNorm.ok).toBe(false);
    expect(dupNorm.conflicts.length).toBeGreaterThan(0);

    // Path traversal escapes must fail closed.
    expect(() =>
      claimOwnedPaths(dir, {
        agentId: "agent-d",
        taskId: "T8",
        ownsPaths: ["../outside.ts"],
        nowMs: 3300,
      }),
    ).toThrow(/escapes/i);
  });

  test("K2 AST normalization catches operator/ASI semantic mutations and braces inside strings while ignoring formatting", () => {
    const dir = makeTmp("k2-ast-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const srcPath = join(dir, "src/math.ts");
    writeFileSync(
      srcPath,
      [
        "export function compute(a: number, b: number): number {",
        '  const label = "brace } inside string";',
        "  if (a < b && label.length > 0) {",
        "    return a + b;",
        "  }",
        "  return a;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const ledger = buildVerificationLedger(dir, "base", ["src/math.ts#compute"]);

    // Pure formatting + comment rewrites produce zero drift.
    writeFileSync(
      srcPath,
      [
        "export function compute(  a: number,   b: number ): number {",
        "  /* comment with } brace */",
        '  const label = "brace } inside string";',
        "  if (  a < b   &&   label.length > 0  ) {",
        "    return a + b;",
        "  }",
        "  return a;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    expect(checkEvidenceDrift(dir, ledger).status).toBe("ready");

    // Operator change (+ -> -) MUST be detected as semantic drift.
    writeFileSync(
      srcPath,
      [
        "export function compute(a: number, b: number): number {",
        '  const label = "brace } inside string";',
        "  if (a < b && label.length > 0) {",
        "    return a - b;",
        "  }",
        "  return a;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    expect(checkEvidenceDrift(dir, ledger).status).toBe("stale");

    // ASI newline after return MUST be detected as semantic drift.
    writeFileSync(
      srcPath,
      [
        "export function compute(a: number, b: number): number {",
        '  const label = "brace } inside string";',
        "  if (a < b && label.length > 0) {",
        "    return",
        "      a + b;",
        "  }",
        "  return a;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    expect(checkEvidenceDrift(dir, ledger).status).toBe("stale");
  });

  test("K3 detects duplicate IDs and rewritten supersedes/rule fields; K4 detects committed edits to locked files", () => {
    const dir = makeTmp("k3k4-");
    runGitFixture(dir, ["init", "-q", "-b", "main"]);
    mkdirSync(join(dir, ".gstack"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/task1.ts"), "export const v = 1;\n", "utf8");
    appendRepoDecisions(dir, [
      { id: "D-01", ts: "2026-03-01T00:00:00Z", host: "h1", title: "Initial", rule: "Rule 1" },
    ]);
    runGitFixture(dir, ["add", "-A"]);
    runGitFixture(dir, ["commit", "-q", "-m", "init"]);
    const baseHead = runGitFixture(dir, ["rev-parse", "HEAD"]);

    // Duplicate ID on append throws.
    expect(() =>
      appendRepoDecisions(dir, [
        { id: "D-01", ts: "2026-03-02T00:00:00Z", host: "h2", title: "Dup", rule: "Rule 2" },
      ]),
    ).toThrow(/duplicate/i);

    // Reordering JSON keys on existing row still validates as append-only, while changing rule fails.
    const logFile = join(dir, ".gstack/decisions.jsonl");
    writeFileSync(
      logFile,
      JSON.stringify({ rule: "Rule 1", title: "Initial", host: "h1", ts: "2026-03-01T00:00:00Z", id: "D-01" }) + "\n",
      "utf8",
    );
    expect(validateAppendOnlyAgainstGitRef(dir, baseHead).ok).toBe(true);
    writeFileSync(
      logFile,
      JSON.stringify({ id: "D-01", ts: "2026-03-01T00:00:00Z", host: "h1", title: "Initial", rule: "TAMPERED" }) + "\n",
      "utf8",
    );
    expect(validateAppendOnlyAgainstGitRef(dir, baseHead).ok).toBe(false);

    // Merge conflict when two branches append the same ID with different rules.
    const bText = JSON.stringify({ id: "D-01", ts: "2026-03-01T00:00:00Z", host: "h1", title: "Init", rule: "R1" }) + "\n";
    const oText = bText + JSON.stringify({ id: "D-02", ts: "2026-03-02T00:00:00Z", host: "h1", title: "A", rule: "Rule A" }) + "\n";
    const tText = bText + JSON.stringify({ id: "D-02", ts: "2026-03-02T00:00:00Z", host: "h2", title: "B", rule: "Rule B" }) + "\n";
    expect(mergeDecisionLogs(bText, oText, tText).ok).toBe(false);

    // K4 verifyLockedFilesIntact catches committed modifications against baseHead (not just uncommitted working tree).
    writeFileSync(join(dir, "src/task1.ts"), "export const v = 2;\n", "utf8");
    runGitFixture(dir, ["add", "src/task1.ts"]);
    runGitFixture(dir, ["commit", "-q", "-m", "sneaky edit to locked task1"]);
    const lockedAfterCommit = verifyLockedFilesIntact(dir, baseHead, ["src/task1.ts"]);
    expect(lockedAfterCommit.intact).toBe(false);
    expect(lockedAfterCommit.modifiedPaths).toContain("src/task1.ts");
  });

  test("file-lock recovers dead PID, never evicts live aged lock; K2 preserves fenced indent & ignores optional semicolons; K3 preserves extension fields; K5 fails closed on corrupt ledger", () => {
    // 1. Atomic file lock: recovers dead-PID lock, refuses to evict live PID even if aged past staleMs.
    const lockDir = makeTmp("lock-");
    const target = join(lockDir, "state.json");
    writeFileSync(target + ".lock", JSON.stringify({ pid: 999999, token: "dead-tok", createdAtMs: Date.now() - 60000 }) + "\n");
    expect(withAtomicFileLock(target, () => 42)).toBe(42);

    writeFileSync(target + ".lock", JSON.stringify({ pid: process.pid, token: "live-tok", createdAtMs: Date.now() - 60000 }) + "\n");
    expect(() => withAtomicFileLock(target, () => 99, { maxAttempts: 4, retryDelayMs: 5, staleMs: 1 })).toThrow(/Could not acquire/);
    // Live owner lock file must still exist untouched.
    expect(readFileSync(target + ".lock", "utf8")).toContain("live-tok");

    // 2. K2: Markdown fenced code block preserves leading indentation; TS optional semicolons normalize cleanly;
    //    buildVerificationLedger reads from verifiedCommit rather than dirty working tree.
    const k2Dir = makeTmp("k2-deep-");
    runGitFixture(k2Dir, ["init", "-q", "-b", "main"]);
    mkdirSync(join(k2Dir, "src"), { recursive: true });
    mkdirSync(join(k2Dir, "docs"), { recursive: true });
    writeFileSync(join(k2Dir, "src/fn.ts"), "export function one(): number {\n  return 1\n}\n");
    writeFileSync(join(k2Dir, "docs/spec.md"), "## Example\n\n~~~python\nif cond:\n    run()\n~~~\n");
    runGitFixture(k2Dir, ["add", "-A"]);
    runGitFixture(k2Dir, ["commit", "-q", "-m", "v1"]);
    const v1Sha = runGitFixture(k2Dir, ["rev-parse", "HEAD"]);

    // Dirty edit after v1 must NOT be blessed when building ledger against v1Sha.
    writeFileSync(join(k2Dir, "src/fn.ts"), "export function one(): number {\n  return 2;\n}\n");
    const ledger = buildVerificationLedger(k2Dir, v1Sha, ["src/fn.ts#one", "docs/spec.md#Example"]);
    expect(checkEvidenceDrift(k2Dir, ledger).drifted_targets).toEqual(["src/fn.ts#one"]);

    // Adding an optional semicolon to v1's return 1 must NOT trigger false drift.
    writeFileSync(join(k2Dir, "src/fn.ts"), "export function one(): number {\n  return 1;\n}\n");
    expect(checkEvidenceDrift(k2Dir, ledger).status).toBe("ready");

    // Dedenting Python statement inside fenced block MUST trigger drift.
    writeFileSync(join(k2Dir, "docs/spec.md"), "## Example\n\n~~~python\nif cond:\nrun()\n~~~\n");
    expect(checkEvidenceDrift(k2Dir, ledger).drifted_targets).toEqual(["docs/spec.md#Example"]);

    // 3. K3: appendRepoDecisions preserves extension fields on historical rows verbatim.
    const k3Dir = makeTmp("k3-ext-");
    mkdirSync(join(k3Dir, ".gstack"), { recursive: true });
    const origLine = JSON.stringify({ id: "D-01", ts: "2026-03-01T00:00:00Z", host: "h1", title: "Init", rule: "R1", sourceRef: "ADR-99" });
    writeFileSync(join(k3Dir, ".gstack/decisions.jsonl"), origLine + "\n", "utf8");
    appendRepoDecisions(k3Dir, [{ id: "D-02", ts: "2026-03-02T00:00:00Z", host: "h2", title: "Next", rule: "R2" }]);
    const rawAfter = readFileSync(join(k3Dir, ".gstack/decisions.jsonl"), "utf8");
    expect(rawAfter.split("\n")[0]).toBe(origLine);

    // 4. K5: malformed claims.json fails closed without overwriting; glob src/*.ts overlaps src/billing.ts.
    expect(detectPathOverlaps(["src/*.ts"], ["src/billing.ts"]).length).toBe(1);
    const k5Dir = makeTmp("k5-corrupt-");
    mkdirSync(join(k5Dir, ".gstack"), { recursive: true });
    writeFileSync(join(k5Dir, ".gstack/claims.json"), JSON.stringify({ claims: "bad", history: [] }), "utf8");
    expect(() =>
      claimOwnedPaths(k5Dir, { agentId: "a", taskId: "T1", ownsPaths: ["src/a.ts"] }),
    ).toThrow(/arrays/i);
    expect(readFileSync(join(k5Dir, ".gstack/claims.json"), "utf8")).toContain('"claims":"bad"');
  });

  test("K5 **/ glob matching, active overlap audit with non-empty history, schema validation; K2 sparse arrays; K4 duplicate IDs; K3 fail-closed tree; token-scoped lock recovery", () => {
    // K5: **/ matches nested and direct paths without regex double-replacement.
    expect(pathsOverlap("src/**/*.ts", "src/nested/foo.ts")).toBe(true);
    expect(pathsOverlap("src/**/*.ts", "src/a/b/c.ts")).toBe(true);
    expect(pathsOverlap("src/**/*.ts", "src/foo.ts")).toBe(true);
    expect(pathsOverlap("src/**/*.ts", "src/nested/foo.js")).toBe(false);

    const k5GlobDir = makeTmp("k5-glob-");
    expect(claimOwnedPaths(k5GlobDir, { agentId: "a", taskId: "T1", ownsPaths: ["src/**/*.ts"], nowMs: 1000 }).ok).toBe(true);
    const conflict = claimOwnedPaths(k5GlobDir, { agentId: "b", taskId: "T2", ownsPaths: ["src/nested/foo.ts"], nowMs: 1100 });
    expect(conflict.ok).toBe(false);
    expect(conflict.conflicts.length).toBe(1);

    // K5: two overlapping active claims + unrelated release history still report doubleClaims > 0.
    const k5ActiveDir = makeTmp("k5-active-");
    mkdirSync(join(k5ActiveDir, ".gstack"), { recursive: true });
    writeFileSync(
      join(k5ActiveDir, ".gstack/claims.json"),
      JSON.stringify({
        claims: [
          { agentId: "a", taskId: "T1", ownsPaths: ["src/shared.ts"], claimedAtMs: 1000, expiresAtMs: 9999999999999 },
          { agentId: "b", taskId: "T2", ownsPaths: ["src/shared.ts"], claimedAtMs: 1005, expiresAtMs: 9999999999999 },
        ],
        history: [
          { action: "release", agentId: "c", taskId: "T0", ownsPaths: ["src/other.ts"], atMs: 900 },
        ],
      }),
      "utf8",
    );
    expect(inspectClaimLedger(k5ActiveDir, 2000).doubleClaims).toBe(1);

    // K5: malformed claim entry fails schema validation in readClaimLedger.
    writeFileSync(
      join(k5ActiveDir, ".gstack/claims.json"),
      JSON.stringify({ claims: [{ agentId: "", taskId: "T1", ownsPaths: ["../escape"], claimedAtMs: 1, expiresAtMs: 2 }], history: [] }),
      "utf8",
    );
    expect(() => readClaimLedger(k5ActiveDir)).toThrow(/Malformed claims/i);

    // K2: sparse array commas are semantic while regular trailing commas are formatting-only.
    expect(normalizeTypeScriptSnippet("const a = [];")).not.toBe(normalizeTypeScriptSnippet("const a = [,];"));
    expect(normalizeTypeScriptSnippet("const a = [1,];")).not.toBe(normalizeTypeScriptSnippet("const a = [1,,];"));
    expect(normalizeTypeScriptSnippet("const a = [1,];")).toBe(normalizeTypeScriptSnippet("const a = [1];"));
    expect(normalizeTypeScriptSnippet("const o = { a: 1, };")).toBe(normalizeTypeScriptSnippet("const o = { a: 1 };"));

    // K4: duplicate directive IDs fail closed on both inject and checkInboxGate.
    const k4Dir = makeTmp("k4-dup-");
    injectInboxDirective(k4Dir, { id: "DIR-1", ts: "2026-04-01T00:00:00Z", scope: "t2", instruction: "First" });
    expect(() =>
      injectInboxDirective(k4Dir, { id: "DIR-1", ts: "2026-04-02T00:00:00Z", scope: "t2", instruction: "Second" }),
    ).toThrow(/Duplicate directive id/i);
    writeFileSync(
      join(k4Dir, ".gstack/inbox.md"),
      "# Queue Directives\n\n## Directive DIR-1\n- timestamp: t1\n- scope: s\nA\n\n## Directive DIR-1\n- timestamp: t2\n- scope: s\nB\n",
      "utf8",
    );
    expect(() => checkInboxGate(k4Dir)).toThrow(/Duplicate directive id/i);

    // K3: atomic append leaves no leftover .tmp files, and corrupt baseRef tree fails closed.
    const k3Dir = makeTmp("k3-atomic-");
    runGitFixture(k3Dir, ["init", "-q", "-b", "main"]);
    appendRepoDecisions(k3Dir, [{ id: "D-01", ts: "2026-04-01T00:00:00Z", host: "h1", title: "T", rule: "R" }]);
    expect(readdirSync(join(k3Dir, ".gstack")).some((f) => f.includes(".tmp."))).toBe(false);
    runGitFixture(k3Dir, ["add", "-A"]);
    runGitFixture(k3Dir, ["commit", "-q", "-m", "init"]);
    const badBase = validateAppendOnlyAgainstGitRef(k3Dir, "0000000000000000000000000000000000000000");
    expect(badBase.ok).toBe(false);

    // file-lock: dead token-scoped reclaim guard is recovered cleanly without leaving artifacts behind.
    const lockDir = makeTmp("lock-reclaim-");
    const stateFile = join(lockDir, "ledger.json");
    writeFileSync(stateFile + ".lock", JSON.stringify({ pid: 999998, token: "dead-main", createdAtMs: Date.now() - 60000 }) + "\n");
    writeFileSync(
      stateFile + ".lock.reclaim.dead-main",
      JSON.stringify({ pid: 999997, token: "dead-reclaimer", createdAtMs: Date.now() - 60000 }) + "\n",
    );
    expect(withAtomicFileLock(stateFile, () => "recovered")).toBe("recovered");
    expect(readdirSync(lockDir).filter((f) => f.includes(".lock"))).toEqual([]);
  });
});
