import { describe, expect, test } from "bun:test";
import { cacheStale, OPTIONAL_SESSION_KEY_PARTS, SESSION_KEY_PARTS, sessionKey, staleParts, type SessionKeyInput } from "../../src/trial/cache.ts";

const input = (): SessionKeyInput => Object.fromEntries(SESSION_KEY_PARTS.map((p, i) => [p, { part: p, n: i }])) as SessionKeyInput;
/** sessionKey(input()).sha256 as the code before output caps computed it, for the fourteen parts in their order. */
const BEFORE_CAPS = "0601f176ff4b45a372941499e1de7eb091694d2f444fb8ff03af3a4d92012a94";

describe("output caps in the session key", () => {
  test("a session with no cap keeps the key it had before caps existed, byte for byte", () => {
    expect([...SESSION_KEY_PARTS]).toEqual(["arm_tree", "task", "sidecar_entry", "fixture_tree", "verifier", "image_digest", "recipe", "model", "host_version", "adapter_sha256", "isolation", "timeout_s", "env_values", "policy"]);
    expect([...OPTIONAL_SESSION_KEY_PARTS]).toEqual(["output_caps", "resolver_mode", "offering", "artifacts"]);
    const plain = sessionKey(input());
    expect(plain.sha256).toBe(BEFORE_CAPS);
    expect(Object.keys(plain.parts)).toEqual([...SESSION_KEY_PARTS]);
    for (const none of [undefined, null]) {
      const key = sessionKey({ ...input(), output_caps: none });
      expect([key.sha256, "output_caps" in key.parts]).toEqual([BEFORE_CAPS, false]);
    }
  });

  test("a capped session has its own key, and each cap changes it", () => {
    const caps = (max_output_tokens: number | null, session_output_cap: number | null) => sessionKey({ ...input(), output_caps: { max_output_tokens, session_output_cap } });
    const neon = caps(28_672, 80_000);
    expect(neon.sha256).not.toBe(BEFORE_CAPS);
    expect(neon.parts.output_caps).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([BEFORE_CAPS, neon.sha256, caps(28_672, 90_000).sha256, caps(20_000, 80_000).sha256, caps(28_672, null).sha256, caps(null, 80_000).sha256]).size).toBe(6);
    expect(caps(28_672, 80_000).sha256).toBe(neon.sha256);
    const { output_caps: _own, ...rest } = neon.parts;
    expect(rest).toEqual(sessionKey(input()).parts);
  });

  test("a cap added, removed or changed since a session ran is a stale part named output_caps", () => {
    const plain = sessionKey(input());
    const capped = sessionKey({ ...input(), output_caps: { max_output_tokens: 28_672, session_output_cap: 80_000 } });
    const other = sessionKey({ ...input(), output_caps: { max_output_tokens: 28_672, session_output_cap: 60_000 } });
    expect(staleParts(plain, plain)).toEqual([]);
    expect(staleParts(capped, capped)).toEqual([]);
    expect(staleParts(plain, capped)).toEqual(["output_caps"]);
    expect(staleParts(capped, plain)).toEqual(["output_caps"]);
    expect(staleParts(capped, other)).toEqual(["output_caps"]);
    expect(cacheStale("cell-1", ["output_caps"]).message).toContain("output_caps");
  });

  test("resolver_mode joins the session key only when non-default, preserving legacy keys byte for byte", () => {
    const plain = sessionKey(input());
    for (const none of [undefined, null]) {
      const key = sessionKey({ ...input(), resolver_mode: none });
      expect([key.sha256, "resolver_mode" in key.parts]).toEqual([BEFORE_CAPS, false]);
    }
    const vec = sessionKey({ ...input(), resolver_mode: "vector" });
    const kw = sessionKey({ ...input(), resolver_mode: "keyword" });
    expect(vec.sha256).not.toBe(BEFORE_CAPS);
    expect(vec.sha256).not.toBe(kw.sha256);
    expect(staleParts(plain, vec)).toEqual(["resolver_mode"]);
    expect(staleParts(vec, kw)).toEqual(["resolver_mode"]);
    expect(cacheStale("cell-1", ["resolver_mode"]).message).toContain("resolver_mode");
  });

  test("offering and artifacts join the session key only when set, preserving legacy keys byte for byte", () => {
    const plain = sessionKey(input());
    for (const none of [undefined, null]) {
      const key = sessionKey({ ...input(), offering: none, artifacts: none });
      expect([key.sha256, "offering" in key.parts, "artifacts" in key.parts]).toEqual([BEFORE_CAPS, false, false]);
    }
    const offA = sessionKey({ ...input(), offering: { mode: "keyword", index_sha256: "a", inject_prompt: true, top_k: 5 } });
    const offB = sessionKey({ ...input(), offering: { mode: "keyword", index_sha256: "b", inject_prompt: true, top_k: 5 } });
    const artA = sessionKey({ ...input(), artifacts: { max_tool_output_bytes: 4096, artifact_max_bytes: 1_048_576 } });
    const artB = sessionKey({ ...input(), artifacts: { max_tool_output_bytes: 8192, artifact_max_bytes: 1_048_576 } });
    expect(staleParts(plain, offA)).toEqual(["offering"]);
    expect(staleParts(offA, offB)).toEqual(["offering"]);
    expect(staleParts(plain, artA)).toEqual(["artifacts"]);
    expect(staleParts(artA, artB)).toEqual(["artifacts"]);
  });
});
