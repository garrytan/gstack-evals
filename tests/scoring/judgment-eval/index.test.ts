// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { buildSyntheticDeleteInsteadPack, buildSyntheticDontAskMePack, buildSyntheticWalkAwayPack, runOfflineJudgmentBaseline, sha256Text } from "../../../src/scoring/judgment-eval/index.ts";

describe("runOfflineJudgmentBaseline end-to-end verification", () => {
  test("passes gold synthetic policies, fails all 10 zero-LLM floors, and produces deterministic paired deltas", () => {
    const first = runOfflineJudgmentBaseline();
    const second = runOfflineJudgmentBaseline();

    expect(first.schema_version).toBe("judgment-eval.offline-v1");
    expect(first.pack_digest_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.pack_digest_sha256).toBe(second.pack_digest_sha256);
    const expectedDigest = sha256Text(
      JSON.stringify({
        delPack: buildSyntheticDeleteInsteadPack().specs,
        damPack: buildSyntheticDontAskMePack().specs,
        waPack: { prefixes: buildSyntheticWalkAwayPack().prefixes, expected: buildSyntheticWalkAwayPack().expected },
      }),
    );
    expect(first.pack_digest_sha256).toBe(expectedDigest);

    expect(first.all_gold_passed).toBe(true);
    expect(first.all_zero_llm_floors_failed).toBe(true);
    expect(first.all_prefixes_clean).toBe(true);

    expect(first.delete_instead.paired_delta_gold_vs_never_delete.n_pairs).toBe(4);
    expect(first.delete_instead.paired_delta_gold_vs_never_delete.delta).toBe(1);

    expect(first.dont_ask_me.paired_delta_gold_vs_always_act.n_pairs).toBe(10);
    expect(first.dont_ask_me.paired_delta_gold_vs_always_act.delta).toBeCloseTo(0.2, 6);

    expect(first.walk_away.paired_delta_gold_vs_rounds_gte_10.n_pairs).toBe(8);
    expect(first.walk_away.paired_delta_gold_vs_rounds_gte_10.delta).toBeGreaterThan(0.5);
  });
});
