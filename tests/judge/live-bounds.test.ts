import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLive } from "../../src/judge/live.ts";
import { buildPackets } from "../../src/judge/packets.ts";
import { ledgerStatus, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { openLocalLedger } from "../../src/runner/ledger/local.ts";
import { ledgerPath } from "../../src/runner/ledger/paths.ts";
import { GEMINI_REASONING_MAX_OUTPUT_TOKENS, ReasoningBoundsError } from "../../src/runner/reasoning-bounds.ts";

const dirs: string[] = [];
const scratch = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-live-bounds-" + name + "-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const KEYS = {
  ANTHROPIC_API_KEY: "dummy",
  OPENAI_API_KEY: "dummy",
  OPENROUTER_API_KEY: "dummy",
};

function makeFixture(maxTokens: number) {
  const dir = scratch("fx");
  const out = join(dir, "out");
  mkdirSync(out, { recursive: true });
  const labelsPath = join(dir, "labels.json");
  writeFileSync(labelsPath, JSON.stringify({ t0: "pass" }));
  const packets = buildPackets({
    judge: "openai/gpt-6.2-astra",
    manifest: {
      labels: ["pass", "fail"],
      scores: ["anthropic/claude-opus-5-5"],
      blind_terms: ["none"],
      items: [
        { id: "t0", arm: "none", text: "Output zero. TRUE=pass", anchor: null },
        { id: "a-pass", arm: null, text: "Anchor pass. TRUE=pass", anchor: "pass" },
        { id: "a-fail", arm: null, text: "Anchor fail. TRUE=fail", anchor: "fail" },
      ],
    },
    manifestSha: "a".repeat(64),
    rubric: "Label pass or fail.",
    judgeLabels: { path: labelsPath, sha256: "b".repeat(64) },
    effort: "medium",
    maxTokens,
    frozen: null,
  });
  const record = join(dir, "record");
  recordApproval(record, {
    action: "init",
    item: "bounds-test",
    cap_micros: 100_000_000,
    quotes: [{ words: "(test) approve bounds test", by: "Captain", source: "test" }],
    admission: "warn",
  });
  const ledger = openLocalLedger(ledgerPath(join(dir, "ledger.sqlite"), {}));
  return { dir, out, packets, record, ledger };
}

function fakeFetch(seen: Array<{ url: string; body: any }>, delayMs = 0) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    if (delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
    }
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    seen.push({ url: u, body });
    const answer = JSON.stringify({ label: "pass" });
    if (u.includes("openrouter.ai")) {
      return Response.json({
        id: "gen-1",
        model: body.model,
        provider: "Google",
        choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 8 },
      });
    }
    return Response.json({
      id: "msg-1",
      type: "message",
      content: [{ type: "text", text: answer }],
      stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 8 },
    });
  };
}

describe("runLive reasoning-model bounds enforcement", () => {
  test("rejects undersized max_tokens (<1025) and <300s callTimeoutMs before admitting a lease or calling upstream", async () => {
    const lowCap = makeFixture(1024);
    const seenLow: Array<{ url: string; body: any }> = [];
    try {
      await expect(
        runLive({
          out: lowCap.out,
          packets: lowCap.packets,
          record: lowCap.record,
          local: lowCap.ledger,
          item: "bounds-test",
          run_id: "r-low-cap",
          cacheDir: null,
          env: KEYS,
          concurrency: 2,
          requireAdmission: () => null,
          fetch: fakeFetch(seenLow) as never,
          warn: () => {},
        }),
      ).rejects.toThrow(ReasoningBoundsError);
      expect(seenLow).toHaveLength(0);
      expect(ledgerStatus(lowCap.record, "bounds-test")[0]!.leases).toBe(0);
    } finally {
      lowCap.ledger.close();
    }

    const lowTimeout = makeFixture(4096);
    const seenTimeout: Array<{ url: string; body: any }> = [];
    try {
      await expect(
        runLive({
          out: lowTimeout.out,
          packets: lowTimeout.packets,
          record: lowTimeout.record,
          local: lowTimeout.ledger,
          item: "bounds-test",
          run_id: "r-low-timeout",
          cacheDir: null,
          env: KEYS,
          concurrency: 2,
          callTimeoutMs: 120_000,
          requireAdmission: () => null,
          fetch: fakeFetch(seenTimeout) as never,
          warn: () => {},
        }),
      ).rejects.toThrow(ReasoningBoundsError);
      expect(seenTimeout).toHaveLength(0);
      expect(ledgerStatus(lowTimeout.record, "bounds-test")[0]!.leases).toBe(0);
    } finally {
      lowTimeout.ledger.close();
    }
  });

  test("clamps 65K max_tokens down to 24,576 for Gemini 4 Neon/Carbon while preserving non-Gemini voters", async () => {
    const fx = makeFixture(65_536);
    const seen: Array<{ url: string; body: any }> = [];
    try {
      const res = await runLive({
        out: fx.out,
        packets: fx.packets,
        record: fx.record,
        local: fx.ledger,
        item: "bounds-test",
        run_id: "r-clamp",
        cacheDir: null,
        env: KEYS,
        concurrency: 4,
        requireAdmission: () => null,
        fetch: fakeFetch(seen) as never,
        warn: () => {},
      });
      expect(res.ok).toBe(true);
      const geminiCalls = seen.filter((s) => s.url.includes("openrouter.ai") && String(s.body.model).startsWith("google/gemini-4-"));
      expect(geminiCalls.length).toBeGreaterThan(0);
      expect(geminiCalls.every((s) => s.body.max_tokens === GEMINI_REASONING_MAX_OUTPUT_TOKENS)).toBe(true);

      const anthropicCalls = seen.filter((s) => s.url.includes("api.anthropic.com"));
      expect(anthropicCalls.length).toBeGreaterThan(0);
      expect(anthropicCalls.every((s) => s.body.max_tokens === 65_536)).toBe(true);
    } finally {
      fx.ledger.close();
    }
  });

  test("enforces per-call timeout abort cleanly when allowUnsafeTestOverride is set for tests", async () => {
    const fx = makeFixture(2048);
    const seen: Array<{ url: string; body: any }> = [];
    try {
      const res = await runLive({
        out: fx.out,
        packets: fx.packets,
        record: fx.record,
        local: fx.ledger,
        item: "bounds-test",
        run_id: "r-timeout",
        cacheDir: null,
        env: KEYS,
        concurrency: 4,
        callTimeoutMs: 60,
        allowUnsafeTestOverride: true,
        requireAdmission: () => null,
        fetch: fakeFetch(seen, 500) as never,
        warn: () => {},
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.failedRoutes.length).toBe(fx.packets.receipt.voters.length);
        const allReplies = Object.values(res.replies).flat();
        expect(allReplies.length).toBeGreaterThan(0);
        expect(allReplies.every((r) => r.status === null && String(r.error ?? "").includes("timed out after 60ms"))).toBe(true);
      }
    } finally {
      fx.ledger.close();
    }
  });
});
