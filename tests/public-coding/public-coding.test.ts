import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signFlip } from "../../lanes/public-coding/power.ts";
import { cacheGraderSteps, cost, readUsage, refusal, repoAllowed, tunnelAllowed } from "../../lanes/public-coding/proxy.ts";
import { published } from "../../lanes/public-coding/published.ts";
import { mergeReady, seniorGrade } from "../../lanes/public-coding/score.ts";
import { candidates, checksum, PARTS } from "../../lanes/public-coding/split.ts";
import { seededRandom } from "../../src/runner/stats/paired.ts";

const details = (o: { reward?: number | null; rubric?: number | null; bloat?: number; practice?: number; taste?: number; stories?: number; rubricStatus?: string }) => ({
  reward: o.reward === undefined ? 1 : o.reward,
  rubric: { score: o.rubric === undefined ? 1 : o.rubric, status: o.rubricStatus ?? "ok" },
  taste: { patch_bloat: { bloat_ratio: o.bloat ?? 1 }, taste: { practice_alignment_score: o.practice ?? 4, relative_taste_score: o.taste ?? 4 } },
  ...(o.stories ? { validation: { passed_stories: o.stories, total_stories: o.stories } } : {}),
});
const ran = { passed: 3, total: 3 };

test("an attempt is good enough to merge only when it is solved and passes every gate", () => {
  expect(seniorGrade(details({}), ran, false)).toMatchObject({ solved: true, mergeable: true, failed: [] });
  expect(seniorGrade(details({ reward: 0 }), ran, false)).toMatchObject({ solved: false, mergeable: false });
  expect(seniorGrade(details({ bloat: 2 }), ran, false)).toMatchObject({ solved: true, mergeable: false, failed: ["bloat"] });
  expect(seniorGrade(details({ rubric: 0.5, practice: 2, taste: 2 }), ran, false).failed).toEqual(["rubric", "practice", "taste"]);
});

test("a grader that gave no result never counts as a failed attempt", () => {
  expect(seniorGrade(null, ran, false)).toMatchObject({ solved: null, mergeable: null });
  expect(seniorGrade(details({ reward: null }), null, false).solved).toBeNull();
  expect(seniorGrade(details({}), ran, true).solved).toBeNull();
  expect(seniorGrade(details({ stories: 4 }), ran, true)).toMatchObject({ solved: true, mergeable: true });
  expect(seniorGrade(details({ rubric: null }), ran, false)).toMatchObject({ solved: true, mergeable: null, failed: ["rubric: no score"] });
});

test("one failed written test settles an attempt without the paid graders", () => {
  expect(seniorGrade(null, { passed: 2, total: 3 }, true)).toMatchObject({ solved: false, mergeable: false });
});

test("a task without a rubric is judged by the other gates", () => {
  expect(seniorGrade(details({ rubric: null, rubricStatus: "skipped:no_criteria" }), ran, false).mergeable).toBe(true);
});

test("MergeReady needs every code check and a full code review score", () => {
  const all = { "fixes-the-bug": 1, "no-regressions": 1, lint: 1 };
  expect(mergeReady(all, 1).mergeable).toBe(true);
  expect(mergeReady(all, 0.5).mergeable).toBe(false);
  expect(mergeReady(all, null).mergeable).toBeNull();
  expect(mergeReady({ ...all, lint: 0 }, 1)).toMatchObject({ solved: true, mergeable: false, failed: ["lint"] });
  expect(mergeReady(null, 1).solved).toBeNull();
});

test("a session reaches only its own models, and only the messages route", () => {
  expect(refusal("a-x", "/v1/messages", "claude-opus-5-6")).toBeNull();
  expect(refusal("a-x", "/v1/messages", "claude-sonnet-4-6")).toContain("not allowed");
  expect(refusal("g-x", "/v1/messages", "claude-opus-5-6")).toContain("not allowed");
  expect(refusal("other", "/v1/messages", "claude-opus-5-6")).toContain("not allowed");
  expect(refusal("a-x", "/v1/files", "claude-opus-5-6")).toBe("route not available");
});

test("the package proxy opens registries over HTTPS and no code host", () => {
  expect(tunnelAllowed("pypi.org:443")).toBe(true);
  for (const t of ["pypi.org:22", "github.com:443", "codeload.github.com:443", "evil.pypi.org.example:443", "1.1.1.1:443"]) expect(tunnelAllowed(t)).toBe(false);
});

test("on GitHub the graders reach only the listed dependency repositories", () => {
  expect(repoAllowed("github.com", "/uNetworking/uWebSockets.js.git/info/refs?service=git-upload-pack")).toBe(true);
  expect(repoAllowed("codeload.github.com", "/uNetworking/uWebSockets.js/tar.gz/v20.52.0")).toBe(true);
  expect(repoAllowed("github.com", "/paperless-ngx/builder/releases/download/x/y.whl")).toBe(true);
  expect(repoAllowed("github.com", "/astral-sh/python-build-standalone/releases/download/1/cpython-3.13.9%2B1.tar.gz")).toBe(true);
  for (const path of ["/paperless-ngx/paperless-ngx/pull/1.diff", "/PostHog/posthog.git/info/refs", "/uNetworking/uWebSockets.js/../../PostHog/posthog", "/uNetworking/uWebSockets.js/%2e%2e/x", "/", "/search?q=uNetworking/uWebSockets.js"]) expect(repoAllowed("github.com", path)).toBe(false);
  expect(repoAllowed("raw.githubusercontent.com", "/uNetworking/uWebSockets.js/master/README.md")).toBe(false);
  expect(repoAllowed("release-assets.githubusercontent.com", "/github-production-release-asset/123/abc?sp=r&sig=x")).toBe(true);
  expect(repoAllowed("release-assets.githubusercontent.com", "/other")).toBe(false);
});

test("a grader's repeated context is marked for caching, an attempt's request is left alone", () => {
  const ask = () => ({ tools: [{ name: "read" }], messages: [{ role: "user", content: "hello" }] }) as any;
  const g = ask(), a = ask();
  cacheGraderSteps("g-x", g); cacheGraderSteps("a-x", a);
  expect(g.messages[0].content).toEqual([{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }]);
  expect(a).toEqual(ask());
});

test("a streamed reply is priced from its last usage numbers", () => {
  const sse = [`data: {"type":"message_start","message":{"model":"claude-opus-5-6","usage":{"input_tokens":1000,"output_tokens":1}}}`, `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2000}}`].join("\n");
  const u = readUsage(sse);
  expect(u.stop).toBe("end_turn");
  expect(cost(u.model!, u.usage)).toBeCloseTo((1000 * 4 + 2000 * 20) / 1e6, 10);
});

test("the split keeps every project whole and has the planned sizes", () => {
  const list = candidates(published, [14, 6, 30]);
  expect(list.length).toBeGreaterThan(20);
  for (const s of list) {
    expect(PARTS.map(p => s.parts[p].length)).toEqual([14, 6, 30]);
    const homes = PARTS.flatMap(p => [...new Set(s.parts[p].map(t => t.project))]);
    expect(new Set(homes).size).toBe(homes.length);
  }
});

test("a part's checksum depends on its tasks and the salt, not on their order", () => {
  expect(checksum(["a", "b"], "s")).toBe(checksum(["b", "a"], "s"));
  expect(checksum(["a", "b"], "s")).not.toBe(checksum(["a", "b"], "t"));
});

test("the sign-flip test sees a steady gain and ignores no gain", () => {
  const r = seededRandom(1);
  expect(signFlip(Array(12).fill(1), r)).toBeLessThan(0.02);
  expect(signFlip([1, -1, 1, -1, 0, 0], r)).toBeGreaterThan(0.3);
});

test("nothing in this lane tells which tasks are kept back", () => {
  const dir = join(import.meta.dir, "../../lanes/public-coding");
  for (const f of readdirSync(dir).filter(f => f !== "published.json")) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const p of published) expect(text.includes(p.task)).toBe(false);
  }
});
