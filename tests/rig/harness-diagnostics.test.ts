import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendHarnessIssue,
  attachElapsedClock,
  DIAGNOSTICS_SUBDIR,
  diagnosticsPath,
  formatElapsedClock,
  HARNESS_ISSUE_CATEGORIES,
  HARNESS_ISSUES_FILENAME,
  hasElapsedClockFlag,
  MAX_DETAILS_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TOOL_NAME_CHARS,
  normalizeIssueSummary,
  prepareHarnessIssue,
  readHarnessIssues,
  redactDiagnosticText,
  REPORT_HARNESS_ISSUE_ACK,
  REPORT_HARNESS_ISSUE_TOOL_NAME,
  REPORT_HARNESS_ISSUE_TOOL_SPEC,
  SHOW_ELAPSED_CLOCK_FLAG,
  summarizeHarnessIssues,
  type ElapsedClockMessage,
} from "../../src/rig/harness-diagnostics.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix + "-"));
  tempDirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("report_harness_issue passive diagnostic channel", () => {
  test("exports strict tool spec, constant non-interactive ack, and non-grading diagnostics path", () => {
    expect(REPORT_HARNESS_ISSUE_TOOL_NAME).toBe("report_harness_issue");
    expect(REPORT_HARNESS_ISSUE_ACK).toBe("Recorded; nobody answers during the run.");
    expect(REPORT_HARNESS_ISSUE_TOOL_SPEC.name).toBe("report_harness_issue");
    expect(REPORT_HARNESS_ISSUE_TOOL_SPEC.input_schema.additionalProperties).toBe(false);
    expect(REPORT_HARNESS_ISSUE_TOOL_SPEC.input_schema.required).toEqual(["category", "summary"]);
    expect(REPORT_HARNESS_ISSUE_TOOL_SPEC.input_schema.properties.category.enum).toEqual([
      ...HARNESS_ISSUE_CATEGORIES,
    ]);
    expect(diagnosticsPath("/tmp/run-1")).toBe(join("/tmp/run-1", DIAGNOSTICS_SUBDIR, HARNESS_ISSUES_FILENAME));
  });

  test("appends valid non-grading JSONL records and deduplicates by (category, normalized_summary)", () => {
    const runDir = makeTemp("harness-diag-happy");
    const logPath = diagnosticsPath(runDir);

    const r1 = appendHarnessIssue(
      logPath,
      {
        category: "tool",
        summary: "Cargo binary missing from PATH!",
        details: "command cargo exited 127 in sandbox",
        tool_name: "bash",
        exit_code: 127,
      },
      {
        now: new Date("2026-12-09T10:00:00.000Z"),
        meta: { session_id: "sess-1", arm: "candidate", model: "claude-opus-5-5", turn: 3 },
      },
    );
    expect(r1.accepted).toBe(true);
    expect(r1.ack).toBe(REPORT_HARNESS_ISSUE_ACK);
    expect(r1.record).not.toBeNull();
    expect(r1.record!.non_grading).toBe(true);
    expect(r1.record!.redacted).toBe(false);
    expect(r1.record!.normalized_summary).toBe("cargo binary missing from path");
    expect(r1.record!.session_id).toBe("sess-1");
    expect(r1.record!.turn).toBe(3);

    const r2 = appendHarnessIssue(
      logPath,
      {
        category: "TOOL",
        summary: "  cargo   binary missing from path  ",
        tool_name: "exec",
        exit_code: 127,
      },
      { now: new Date("2026-12-09T10:05:00.000Z") },
    );
    expect(r2.accepted).toBe(true);
    expect(r2.ack).toBe(REPORT_HARNESS_ISSUE_ACK);
    expect(r2.record!.dedup_key).toBe(r1.record!.dedup_key);

    const r3 = appendHarnessIssue(
      logPath,
      {
        category: "fixture",
        summary: "Cargo binary missing from PATH!",
        exit_code: 1,
      },
      { now: new Date("2026-12-09T10:02:00.000Z") },
    );
    expect(r3.accepted).toBe(true);
    expect(r3.record!.dedup_key).not.toBe(r1.record!.dedup_key);

    const summary = summarizeHarnessIssues(logPath);
    expect(summary.non_grading).toBe(true);
    expect(summary.total_reports).toBe(3);
    expect(summary.unique_issues).toBe(2);
    expect(summary.malformed_lines).toBe(0);
    expect(summary.by_category).toEqual({ tool: 2, fixture: 1 });
    expect(summary.issues[0]).toMatchObject({
      category: "tool",
      normalized_summary: "cargo binary missing from path",
      count: 2,
      first_seen: "2026-12-09T10:00:00.000Z",
      last_seen: "2026-12-09T10:05:00.000Z",
      tool_names: ["bash", "exec"],
      exit_codes: [127],
    });
    expect(summary.issues[1]).toMatchObject({
      category: "fixture",
      normalized_summary: "cargo binary missing from path",
      count: 1,
      exit_codes: [1],
    });
  });

  test("redacts provider secrets, env credentials, URL userinfo, PEM keys, code fences, diffs, and long payloads", () => {
    const fakeAnthropic = "sk-" + "ant-api03-abcdefghijklmnop";
    const fakeGithub = "ghp_" + "AbCdEf0123456789GhIjKlMn";
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeGoogle = "AIza" + "SyD-ExampleKeyValue0123456789abcd";
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiJ0ZXN0In0" + "." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV";
    const fakePem = "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0\n-----END " + "PRIVATE KEY-----";
    const fakeEnvSecret = "ultra-secret-env-val-98765";
    const env = { CUSTOM_API_KEY: fakeEnvSecret, HARMLESS_VAR: "keep-me" };

    const secretInput = [
      "auth failed with " + fakeAnthropic,
      "and " + fakeGithub + " " + fakeAws + " " + fakeGoogle + " " + fakeJwt,
      "url https://alice:s3cr3tpass@example.com/repo.git DB_PASSWORD=mysecretvalue header authorization: Bearer tok123456789012345 env " + fakeEnvSecret,
    ].join(" ");
    const scrubbed = redactDiagnosticText(secretInput, { maxChars: 600, singleLine: true, env });
    expect(scrubbed.redacted).toBe(true);
    for (const secret of [fakeAnthropic, fakeGithub, fakeAws, fakeGoogle, fakeJwt, fakeEnvSecret, "s3cr3tpass", "mysecretvalue", "tok123456789012345"]) {
      expect(scrubbed.text).not.toContain(secret);
    }

    const pemScrubbed = redactDiagnosticText("key leak: " + fakePem, { maxChars: 300, env });
    expect(pemScrubbed.redacted).toBe(true);
    expect(pemScrubbed.text).toContain("[REDACTED_PRIVATE_KEY]");
    expect(pemScrubbed.text).not.toContain("MIIEvQIBADAN");

    const fencedScrubbed = redactDiagnosticText("saw source:\n```ts\nconst x = 'private-file-body';\n```", { maxChars: 300, env });
    expect(fencedScrubbed.redacted).toBe(true);
    expect(fencedScrubbed.text).toContain("[REDACTED_FILE_CONTENT]");
    expect(fencedScrubbed.text).not.toContain("private-file-body");

    const diffScrubbed = redactDiagnosticText("patch error\ndiff --git a/secret.ts b/secret.ts\n@@ -1,2 +1,2 @@\n-oldSecretLine\n+newSecretLine", { maxChars: 300, env });
    expect(diffScrubbed.redacted).toBe(true);
    expect(diffScrubbed.text).toContain("[REDACTED_FILE_CONTENT]");
    expect(diffScrubbed.text).not.toContain("oldSecretLine");

    const multiLineDump = "line one\nline two\nline three\nline four secret body\nline five";
    const multiScrubbed = redactDiagnosticText(multiLineDump, { maxChars: 300, env });
    expect(multiScrubbed.redacted).toBe(true);
    expect(multiScrubbed.text).toContain("[REDACTED_FILE_CONTENT]");
    expect(multiScrubbed.text).not.toContain("line four secret body");

    const hugeSummary = "x".repeat(MAX_SUMMARY_CHARS + 100);
    const hugeDetails = "y".repeat(MAX_DETAILS_CHARS + 100);
    const hugeTool = "z".repeat(MAX_TOOL_NAME_CHARS + 50);
    const prepared = prepareHarnessIssue(
      { category: "environment", summary: hugeSummary, details: hugeDetails, tool_name: hugeTool },
      { env },
    );
    expect(prepared.accepted).toBe(true);
    expect(prepared.record!.redacted).toBe(true);
    expect(prepared.record!.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    expect(prepared.record!.summary.endsWith("...")).toBe(true);
    expect(prepared.record!.details!.length).toBeLessThanOrEqual(MAX_DETAILS_CHARS);
    expect(prepared.record!.details!.endsWith("...")).toBe(true);
    expect(prepared.record!.tool_name!.length).toBeLessThanOrEqual(MAX_TOOL_NAME_CHARS);
    expect(prepared.record!.tool_name!.endsWith("...")).toBe(true);
  });

  test("handles malformed inputs and corrupted JSONL lines gracefully without crashing", () => {
    const runDir = makeTemp("harness-diag-malformed");
    const logPath = diagnosticsPath(runDir);

    for (const bad of [null, undefined, "oops", 42, [], {}, { category: "tool" }, { summary: "   " }, { summary: "!!!" }]) {
      const res = appendHarnessIssue(logPath, bad);
      expect(res.accepted).toBe(false);
      expect(res.ack).toBe(REPORT_HARNESS_ISSUE_ACK);
      expect(res.record).toBeNull();
    }
    expect(existsSync(logPath)).toBe(false);

    // Unknown category coerces cleanly to "other"; non-integer exit_code is ignored as null.
    const coerced = appendHarnessIssue(logPath, {
      category: "weird-unknown-category",
      summary: "Sandbox socket timed out",
      exit_code: 1.5,
    });
    expect(coerced.accepted).toBe(true);
    expect(coerced.record!.category).toBe("other");
    expect(coerced.record!.exit_code).toBeNull();

    // Corrupted JSONL lines are counted in malformed_lines without breaking reads or summaries.
    const existing = readFileSync(logPath, "utf8");
    writeFileSync(logPath, existing + "{not valid json\n{\"schema_version\":99}\n");
    const read = readHarnessIssues(logPath);
    expect(read.records).toHaveLength(1);
    expect(read.malformedLines).toBe(2);

    const summary = summarizeHarnessIssues(logPath);
    expect(summary.total_reports).toBe(1);
    expect(summary.unique_issues).toBe(1);
    expect(summary.malformed_lines).toBe(2);
    expect(normalizeIssueSummary("  Hello, World! 42  ")).toBe("hello world 42");
  });

  test("redacts quoted JSON and escaped JSON credentials, accepts Unicode summaries, and never throws on unwritable disk", () => {
    const dir = makeTemp("harness-diag-hardened");
    const logPath = diagnosticsPath(dir);

    const jsonSecret = appendHarnessIssue(
      logPath,
      {
        category: "tool_failure",
        summary: 'Response contained {"password":"fixture-password-999","status":"ok"}',
        details: 'Payload: {"api_key": "Bearer json-tok-777", "cookie": "sid=abc def"} and {\"passwd\":\"escaped-pass-321\"}',
      },
      { env: {} },
    );
    expect(jsonSecret.accepted).toBe(true);
    expect(jsonSecret.persisted).toBe(true);
    expect(jsonSecret.ack).toBe(REPORT_HARNESS_ISSUE_ACK);
    expect(jsonSecret.record!.redacted).toBe(true);
    const written = readFileSync(logPath, "utf8");
    expect(written).not.toContain("fixture-password-999");
    expect(written).not.toContain("json-tok-777");
    expect(written).not.toContain("sid=abc def");
    expect(written).not.toContain("escaped-pass-321");
    expect(jsonSecret.record!.summary).toContain('"status":"ok"');
    expect(jsonSecret.record!.summary).toBe('Response contained {"password":"[scrubbed]","status":"ok"}');

    // Non-ASCII / CJK summaries normalize cleanly without being discarded.
    const cjk1 = appendHarnessIssue(logPath, { category: "sandbox_timeout", summary: "工具超时：数据库连接失败" });
    const cjk2 = appendHarnessIssue(logPath, { category: "sandbox_timeout", summary: "工具超时 数据库连接失败！" });
    const jp = appendHarnessIssue(logPath, { category: "tool_failure", summary: "ツールがタイムアウトしました" });
    expect(cjk1.accepted).toBe(true);
    expect(cjk1.persisted).toBe(true);
    expect(cjk1.record!.normalized_summary).toBe("工具超时 数据库连接失败");
    expect(cjk2.record!.dedup_key).toBe(cjk1.record!.dedup_key);
    expect(jp.accepted).toBe(true);
    expect(jp.persisted).toBe(true);

    // Unwritable path (parent is a regular file, not a directory) returns the constant ack without throwing.
    const blockerFile = join(dir, "not-a-dir");
    writeFileSync(blockerFile, "file", "utf8");
    const blocked = appendHarnessIssue(join(blockerFile, "harness-issues.jsonl"), {
      category: "missing_binary",
      summary: "rg binary missing in sandbox",
    });
    expect(blocked.accepted).toBe(true);
    expect(blocked.persisted).toBe(false);
    expect(blocked.ack).toBe(REPORT_HARNESS_ISSUE_ACK);
    expect(blocked.record).not.toBeNull();
    expect(typeof blocked.write_error).toBe("string");
    expect(blocked.write_error!.length).toBeGreaterThan(0);

    // Backslash run with unclosed quote never stalls and still redacts subsequent secrets in linear time.
    const backslashAttack = 'token="' + "\\".repeat(200) + '\n api_key="sk-abcdefSECRET"';
    const t0 = performance.now();
    const bs = redactDiagnosticText(backslashAttack, { maxChars: 500, singleLine: false, env: {} });
    expect(performance.now() - t0).toBeLessThan(100);
    expect(bs.redacted).toBe(true);
    expect(bs.text).not.toContain("sk-abcdefSECRET");

    // Unquoted credentials containing embedded backslashes are fully scrubbed.
    const withBackslash = redactDiagnosticText("password=abc\\SECRETTAIL", { maxChars: 500, singleLine: true, env: {} });
    expect(withBackslash.redacted).toBe(true);
    expect(withBackslash.text).toBe("password=[scrubbed]");
    expect(withBackslash.text).not.toContain("SECRETTAIL");

    // Truncated / unclosed quoted secrets at EOF or before newline are still scrubbed.
    const eofTrunc = redactDiagnosticText('password="hunter2', { maxChars: 500, singleLine: true, env: {} });
    expect(eofTrunc.redacted).toBe(true);
    expect(eofTrunc.text).toBe('password="[scrubbed]');
    expect(eofTrunc.text).not.toContain("hunter2");

    const nlTrunc = redactDiagnosticText('token="abc123\nstatus=ok', { maxChars: 500, singleLine: false, env: {} });
    expect(nlTrunc.redacted).toBe(true);
    expect(nlTrunc.text).not.toContain("abc123");
    expect(nlTrunc.text).toContain("status=ok");

    // Multiline credential after separator (DB_PASSWORD:\n  secret and password:\n"secret").
    const multiUnquoted = redactDiagnosticText("config:\nDB_PASSWORD:\n  hunter2", { maxChars: 500, singleLine: false, env: {} });
    expect(multiUnquoted.redacted).toBe(true);
    expect(multiUnquoted.text).not.toContain("hunter2");
    const multiQuoted = redactDiagnosticText('password:\n"hunter3"', { maxChars: 500, singleLine: false, env: {} });
    expect(multiQuoted.redacted).toBe(true);
    expect(multiQuoted.text).not.toContain("hunter3");

    // Full HTTP Cookie and Set-Cookie headers scrub every semicolon-separated cookie (not just the first).
    const cookieHeader = redactDiagnosticText("Cookie: theme=dark; sid=secret-session-99; lang=en\nHost: api.example.com", {
      maxChars: 500,
      singleLine: false,
      env: {},
    });
    expect(cookieHeader.redacted).toBe(true);
    expect(cookieHeader.text).not.toContain("secret-session-99");
    expect(cookieHeader.text).not.toContain("theme=dark");
    expect(cookieHeader.text).toContain("Host: api.example.com");

    const setCookie = redactDiagnosticText("Set-Cookie: pref=1; session_token=live-cookie-88; HttpOnly", {
      maxChars: 500,
      singleLine: true,
      env: {},
    });
    expect(setCookie.redacted).toBe(true);
    expect(setCookie.text).not.toContain("live-cookie-88");

    // Non-secret false-positive safety: normal text and non-credential keys stay intact.
    const benign = redactDiagnosticText('status: "ok", token_count: 42, cookie_banner: enabled, password reset failed', {
      maxChars: 500,
      singleLine: true,
      env: {},
    });
    expect(benign.redacted).toBe(false);
    expect(benign.text).toBe('status: "ok", token_count: 42, cookie_banner: enabled, password reset failed');

    // Long unbroken non-delimiter string + long backslash run stay strictly linear (< 100ms).
    const longWord = "a".repeat(50_000) + ' password="final-secret-77"';
    const tLong = performance.now();
    const longRes = redactDiagnosticText(longWord, { maxChars: 500, singleLine: true, env: {} });
    expect(performance.now() - tLong).toBeLessThan(100);
    expect(longRes.redacted).toBe(true);
    expect(longRes.text).not.toContain("final-secret-77");
  });
});

describe("opt-in elapsed-time clock formatter (--show-elapsed-clock)", () => {
  test("formats elapsed clock exactly with and without budget and rejects invalid inputs", () => {
    expect(SHOW_ELAPSED_CLOCK_FLAG).toBe("--show-elapsed-clock");
    expect(formatElapsedClock({ elapsedSeconds: 340, budgetSeconds: 1800 })).toBe("[clock] elapsed 340s / 1800s");
    expect(formatElapsedClock({ elapsedSeconds: 340.9, budgetSeconds: 1800.7 })).toBe("[clock] elapsed 340s / 1800s");
    expect(formatElapsedClock({ elapsedSeconds: 0, budgetSeconds: 60 })).toBe("[clock] elapsed 0s / 60s");
    expect(formatElapsedClock({ elapsedSeconds: 340 })).toBe("[clock] elapsed 340s");
    expect(formatElapsedClock({ elapsedSeconds: 340, budgetSeconds: null })).toBe("[clock] elapsed 340s");

    expect(() => formatElapsedClock({ elapsedSeconds: -1 })).toThrow(RangeError);
    expect(() => formatElapsedClock({ elapsedSeconds: Number.NaN })).toThrow(RangeError);
    expect(() => formatElapsedClock({ elapsedSeconds: 10, budgetSeconds: 0 })).toThrow(RangeError);
    expect(() => formatElapsedClock({ elapsedSeconds: 10, budgetSeconds: -5 })).toThrow(RangeError);

    expect(hasElapsedClockFlag(["--foo", "--show-elapsed-clock"])).toBe(true);
    expect(hasElapsedClockFlag(["--foo"])).toBe(false);
    expect(hasElapsedClockFlag(["--", "--show-elapsed-clock"])).toBe(false);
  });

  test("appends strictly to the newest user or tool message and guarantees byte-invariant system prefix", () => {
    const systemPrompt = "You are an automated coding assistant.\nCached prefix line 2.";
    const messages: ElapsedClockMessage[] = [
      { role: "system", content: "Secondary system instructions." },
      { role: "user", content: "Fix the failing parser test." },
      { role: "assistant", content: "Running tests now." },
      { role: "tool", content: "exit 1: expected 2, got 3" },
    ];
    const snapshotBefore = JSON.stringify({ system: systemPrompt, messages });

    // Opt-in disabled: exact byte-for-byte no-op.
    const disabled = attachElapsedClock(
      { system: systemPrompt, messages },
      { enabled: false, elapsedSeconds: 340, budgetSeconds: 1800 },
    );
    expect(disabled.system).toBe(systemPrompt);
    expect(disabled.messages).toEqual(messages);

    // Opt-in enabled: appends strictly to newest user/tool message (index 3, tool); system and earlier messages byte-identical.
    const enabled = attachElapsedClock(
      { system: systemPrompt, messages },
      { enabled: true, elapsedSeconds: 340, budgetSeconds: 1800 },
    );
    expect(enabled.system).toBe(systemPrompt);
    expect(Buffer.from(enabled.system!, "utf8").equals(Buffer.from(systemPrompt, "utf8"))).toBe(true);
    expect(enabled.messages[0]).toBe(messages[0]);
    expect(enabled.messages[1]).toBe(messages[1]);
    expect(enabled.messages[2]).toBe(messages[2]);
    expect(enabled.messages[3]!.content).toBe("exit 1: expected 2, got 3\n[clock] elapsed 340s / 1800s");
    // Input payload and objects were never mutated.
    expect(JSON.stringify({ system: systemPrompt, messages })).toBe(snapshotBefore);

    // Block-array content on newest user message without a task budget.
    const blockMessages: ElapsedClockMessage[] = [
      { role: "system", content: "Frozen system prompt." },
      { role: "user", content: [{ type: "text", text: "Check build output." }] },
      { role: "assistant", content: "Checking." },
    ];
    const withBlocks = attachElapsedClock(
      { system: systemPrompt, messages: blockMessages },
      { enabled: true, elapsedSeconds: 95 },
    );
    expect(withBlocks.system).toBe(systemPrompt);
    expect(withBlocks.messages[0]).toBe(blockMessages[0]);
    expect(withBlocks.messages[2]).toBe(blockMessages[2]);
    expect(withBlocks.messages[1]!.content).toEqual([
      { type: "text", text: "Check build output." },
      { type: "text", text: "[clock] elapsed 95s" },
    ]);
    expect(blockMessages[1]!.content).toEqual([{ type: "text", text: "Check build output." }]);

    // When no user or tool message exists, never mutates system or assistant messages.
    const systemOnly: ElapsedClockMessage[] = [
      { role: "system", content: "Frozen system prompt." },
      { role: "assistant", content: "Ready." },
    ];
    const unchanged = attachElapsedClock(
      { system: systemPrompt, messages: systemOnly },
      { enabled: true, elapsedSeconds: 120, budgetSeconds: 600 },
    );
    expect(unchanged.system).toBe(systemPrompt);
    expect(unchanged.messages).toEqual(systemOnly);
  });
});

describe("pre-wiring hardening for cookie tails, URL credentials, auth whitespace, and torn JSONL tails", () => {
  test("scrubs full RFC 6265 quoted and JSON Cookie/Set-Cookie values through end-of-line without over-redacting next line or JSON siblings", () => {
    const quotedCookie = redactDiagnosticText('Cookie: a="x y"; b=2; sid=secret_tail', { maxChars: 240 });
    expect(quotedCookie.redacted).toBe(true);
    expect(quotedCookie.text).toBe("Cookie: [scrubbed]");
    expect(quotedCookie.text).not.toContain("x y");
    expect(quotedCookie.text).not.toContain("b=2");
    expect(quotedCookie.text).not.toContain("secret_tail");

    const jsonCookie = redactDiagnosticText('Set-Cookie: user={"id":"u1","tok":"s3cr3t"}; Path=/; HttpOnly', { maxChars: 240 });
    expect(jsonCookie.redacted).toBe(true);
    expect(jsonCookie.text).toBe("Set-Cookie: [scrubbed]");
    expect(jsonCookie.text).not.toContain("u1");
    expect(jsonCookie.text).not.toContain("s3cr3t");

    const leadingQuotedCookie = redactDiagnosticText('Cookie: "first_secret"; second=leak_val', { maxChars: 240 });
    expect(leadingQuotedCookie.redacted).toBe(true);
    expect(leadingQuotedCookie.text).toBe("Cookie: [scrubbed]");
    expect(leadingQuotedCookie.text).not.toContain("first_secret");
    expect(leadingQuotedCookie.text).not.toContain("leak_val");

    // Negative direction: next header line after newline stays intact, and JSON sibling keys survive.
    const multilineHeader = redactDiagnosticText('Cookie: a="x y"; b=2\nHost: api.example.com', { maxChars: 240 });
    expect(multilineHeader.redacted).toBe(true);
    expect(multilineHeader.text).toBe("Cookie: [scrubbed]\nHost: api.example.com");

    const jsonObj = redactDiagnosticText(JSON.stringify({ Cookie: 'a="x y"; b=2', safe: "keep_me" }), { maxChars: 240 });
    expect(jsonObj.redacted).toBe(true);
    expect(jsonObj.text).toContain('"safe":"keep_me"');
    expect(jsonObj.text).not.toContain("x y");
    expect(jsonObj.text).not.toContain("b=2");
  });

  test("scrubs password-only URLs, punctuation-bearing passwords, and digit/sign-prefixed schemes in strictly linear time without touching passwordless URLs", () => {
    const authUrl = (scheme: string, user: string, pass: string, rest: string): string =>
      [scheme, "://", user, ":", pass, "@", rest].join("");

    const redisPwOnly = redactDiagnosticText("connect failed " + authUrl("redis", "", "super_secret_pw", "127.0.0.1:6379/0"), { maxChars: 240 });
    expect(redisPwOnly.redacted).toBe(true);
    expect(redisPwOnly.text).toBe("connect failed " + authUrl("redis", "", "[scrubbed]", "127.0.0.1:6379/0"));
    expect(redisPwOnly.text).not.toContain("super_secret_pw");

    const digitPrefixed = redactDiagnosticText("retry " + authUrl("2https", "alice", "hunter2", "proxy.example.test/v1"), { maxChars: 240 });
    expect(digitPrefixed.redacted).toBe(true);
    expect(digitPrefixed.text).toBe("retry " + authUrl("2https", "[scrubbed]", "[scrubbed]", "proxy.example.test/v1"));
    expect(digitPrefixed.text).not.toContain("alice");
    expect(digitPrefixed.text).not.toContain("hunter2");

    const signPrefixed = redactDiagnosticText(
      [
        "err",
        authUrl("+redis", "", "pw_plus", "cache"),
        authUrl("-amqp", "bob", "pw_minus", "mq"),
        authUrl(".http", "u", "p@ss", "host:8080/p"),
      ].join(" "),
      { maxChars: 240 },
    );
    expect(signPrefixed.redacted).toBe(true);
    expect(signPrefixed.text).not.toContain("pw_plus");
    expect(signPrefixed.text).not.toContain("pw_minus");
    expect(signPrefixed.text).not.toContain("p@ss");
    expect(signPrefixed.text).toContain(authUrl("+redis", "", "[scrubbed]", "cache"));
    expect(signPrefixed.text).toContain(authUrl("-amqp", "[scrubbed]", "[scrubbed]", "mq"));
    expect(signPrefixed.text).toContain(authUrl(".http", "[scrubbed]", "[scrubbed]", "host:8080/p"));

    // Punctuation-bearing passwords (including ? # " < > ; , ' ( ) ] }) must scrub cleanly without leaking,
    // while hosts followed by JSON quotes or query/fragment @ stay intact.
    for (const pw of ["p;ss", "p,ss", "p'ss", "p(s)s", "p]s}s", "pa?ss1", "pa#ss1", 'pa"ss1', "pa<ss1", "pa>ss1"]) {
      const punct = redactDiagnosticText("db err " + authUrl("postgres", "alice", pw, "db.example.test/app"), { maxChars: 240 });
      expect(punct.redacted).toBe(true);
      expect(punct.text).toBe("db err " + authUrl("postgres", "[scrubbed]", "[scrubbed]", "db.example.test/app"));
      expect(punct.text).not.toContain(pw);
      expect(punct.text).not.toContain("alice");
    }
    const hostWithQueryAt = redactDiagnosticText("q " + authUrl("postgres", "alice", "pw1", "db.example.test") + "?foo=bar" + "@baz", { maxChars: 240 });
    expect(hostWithQueryAt.redacted).toBe(true);
    expect(hostWithQueryAt.text).toBe("q " + authUrl("postgres", "[scrubbed]", "[scrubbed]", "db.example.test") + "?foo=bar" + "@baz");
    const jsonWithCredUrl = redactDiagnosticText(JSON.stringify({ url: authUrl("postgres", "alice", "pw1", "db.example.test"), note: "a" + "@b" }), { maxChars: 240 });
    expect(jsonWithCredUrl.redacted).toBe(true);
    expect(jsonWithCredUrl.text).toContain('"note":"a' + '@b"');
    expect(jsonWithCredUrl.text).not.toContain("pw1");

    // Negative direction: passwordless URLs, ports, JSON siblings, query/fragment @, and non-letter schemes stay intact.
    const cleanInput = [
      "ssh://git@github.com:22/org/repo",
      "redis://:@host",
      JSON.stringify({ url: "http://host", note: "a:b" + "@c" }),
      "https://example.test/p?k=a:b" + "@c",
      authUrl("123", "u", "p", "h"),
    ].join(" ");
    const clean = redactDiagnosticText(cleanInput, { maxChars: 240 });
    expect(clean.redacted).toBe(false);
    expect(clean.text).toBe(cleanInput);

    // Strictly linear-time O(n) check on 65k-char adversarial inputs.
    const t0 = performance.now();
    redactDiagnosticText("a".repeat(65_536), { maxChars: 240 });
    redactDiagnosticText("a://".repeat(16_384), { maxChars: 240 });
    redactDiagnosticText("2https://" + ":".repeat(65_536), { maxChars: 240 });
    // gstack-timing-ok: regression bound verifying O(n) single-pass URL redaction does not backtrack quadratically
    expect(performance.now() - t0).toBeLessThan(250);
  });

  test("skips arbitrary horizontal whitespace after Authorization scheme before scrubbing token without eating next line", () => {
    const spaces25 = " ".repeat(25);
    const tabs20 = "\t".repeat(20);
    const bearer = redactDiagnosticText("Authorization: Bearer" + spaces25 + "live_secret_token_99", { maxChars: 240 });
    expect(bearer.redacted).toBe(true);
    expect(bearer.text).toBe("Authorization: [scrubbed]");
    expect(bearer.text).not.toContain("live_secret_token_99");

    const tokenTabs = redactDiagnosticText("Authorization: Token" + tabs20 + "tok_secret_tabs_88", { maxChars: 240 });
    expect(tokenTabs.redacted).toBe(true);
    expect(tokenTabs.text).toBe("Authorization: [scrubbed]");
    expect(tokenTabs.text).not.toContain("tok_secret_tabs_88");

    const basicSpaced = redactDiagnosticText("Authorization:" + spaces25 + "Basic" + spaces25 + "dXNlcjpwYXNz", { maxChars: 240 });
    expect(basicSpaced.redacted).toBe(true);
    expect(basicSpaced.text).toBe("Authorization: [scrubbed]");
    expect(basicSpaced.text).not.toContain("dXNlcjpwYXNz");

    // Partially redacted placeholder followed by unscrubbed suffix must scrub the full value,
    // while standalone [scrubbed] followed by a delimiter or EOF stays intact without double brackets.
    const partialSuffix = redactDiagnosticText("Authorization: Bearer [scrubbed]%2Fsecret_tail next=ok", { maxChars: 240 });
    expect(partialSuffix.redacted).toBe(true);
    expect(partialSuffix.text).toBe("Authorization: [scrubbed] next=ok");
    expect(partialSuffix.text).not.toContain("secret_tail");

    const plainPlaceholderTail = redactDiagnosticText("token=[scrubbed]_leak_suffix, ok=1", { maxChars: 240 });
    expect(plainPlaceholderTail.redacted).toBe(true);
    expect(plainPlaceholderTail.text).toBe("token=[scrubbed], ok=1");
    expect(plainPlaceholderTail.text).not.toContain("leak_suffix");

    const exactPlaceholder = redactDiagnosticText("token=[scrubbed], ok=1", { maxChars: 240 });
    expect(exactPlaceholder.text).toBe("token=[scrubbed], ok=1");

    // Negative direction: scheme with trailing whitespace and no token does not eat the next line, and runs in O(n).
    const t0 = performance.now();
    const emptyAuth = redactDiagnosticText("Authorization: Bearer" + " ".repeat(20_000) + "\nstatus: healthy", { maxChars: 240 });
    // gstack-timing-ok: regression bound verifying O(n) horizontal whitespace skipping after Authorization scheme
    expect(performance.now() - t0).toBeLessThan(250);
    expect(emptyAuth.text).toContain("status: healthy");
  });

  test("tolerates a torn partial final JSONL line on summary read and isolates it before appending the next healthy record", () => {
    const dir = makeTemp("harness-diag-torn");
    const logPath = diagnosticsPath(dir);

    const first = appendHarnessIssue(
      logPath,
      { category: "tool", summary: "rg binary missing in sandbox" },
      { now: new Date("2026-12-09T18:00:00Z") },
    );
    expect(first.persisted).toBe(true);

    // Simulate a crash leaving a torn partial JSONL line with no trailing newline.
    writeFileSync(logPath, readFileSync(logPath, "utf8") + '{"schema_version":1,"non_grading":true,"summary":"torn', "utf8");

    // Read/summarize tolerates the torn tail without throwing and counts it as malformed.
    const mid = summarizeHarnessIssues(logPath);
    expect(mid.total_reports).toBe(1);
    expect(mid.malformed_lines).toBe(1);
    expect(mid.issues[0]!.sample_summary).toBe("rg binary missing in sandbox");

    // Appending the next healthy record inserts a newline separator so the torn tail never corrupts the new record.
    const second = appendHarnessIssue(
      logPath,
      { category: "permissions", summary: "workspace cache read-only" },
      { now: new Date("2026-12-09T18:01:00Z") },
    );
    expect(second.persisted).toBe(true);

    const after = summarizeHarnessIssues(logPath);
    expect(after.total_reports).toBe(2);
    expect(after.unique_issues).toBe(2);
    expect(after.malformed_lines).toBe(1);
    expect(after.issues.map((i) => i.category).sort()).toEqual(["permissions", "tool"]);

    // Negative direction: appending to a clean newline-terminated file adds zero blank lines or malformed counts.
    const cleanPath = join(dir, "clean", "harness-issues.jsonl");
    appendHarnessIssue(cleanPath, { category: "timeout", summary: "first clean record" });
    appendHarnessIssue(cleanPath, { category: "timeout", summary: "second clean record" });
    const rawClean = readFileSync(cleanPath, "utf8");
    expect(rawClean.endsWith("\n")).toBe(true);
    expect(rawClean.split("\n").filter((l) => l.length > 0)).toHaveLength(2);
    const cleanSummary = summarizeHarnessIssues(cleanPath);
    expect(cleanSummary.total_reports).toBe(2);
    expect(cleanSummary.malformed_lines).toBe(0);

    // Append-only (write-only 0o200) diagnostics log still persists subsequent records even when tail probe cannot read.
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const woDir = makeTemp("harness-diag-writeonly");
      const woLog = diagnosticsPath(woDir);
      expect(appendHarnessIssue(woLog, { category: "tool", summary: "first write before chmod" }).persisted).toBe(true);
      chmodSync(woLog, 0o200);
      try {
        const secondWo = appendHarnessIssue(woLog, { category: "timeout", summary: "second write while write-only" });
        expect(secondWo.persisted).toBe(true);
      } finally {
        chmodSync(woLog, 0o600);
      }
      const woParsed = readHarnessIssues(woLog);
      expect(woParsed.records).toHaveLength(2);
      expect(woParsed.malformedLines).toBe(0);
    }
  });
});
