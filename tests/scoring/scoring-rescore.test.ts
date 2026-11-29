// Copyright (c) 2026 Garry Tan. MIT License.
// scripts/scoring-rescore.ts and scripts/gst-3226-rescore-targets.json: GST-3226's re-score proof. The proof itself reads
// stored judge outputs that stay outside the repo, so this keyless test checks only the committed half: the two targets
// carry digests, never raw outputs, and the script refuses a target or flag it does not know before reading anything.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../scripts/scoring-rescore.ts";

const targets = JSON.parse(readFileSync(join(import.meta.dir, "../../scripts/gst-3226-rescore-targets.json"), "utf8"));

describe("GST-3226 re-score targets", () => {
  test("two targets, each naming its result, its drive export with tarball digests, and byte-identical expectations", () => {
    expect(targets.schema).toBe("gst-3226-rescore-targets.v1");
    expect(targets.targets.map((t: any) => t.id)).toEqual(["geva-589", "geva-583"]);
    for (const t of targets.targets) {
      expect(t.result_pr).toMatch(/^garrytan\/gstack-evals#\d+$/);
      for (const f of [t.stored.judge_tgz, t.stored.sessions_tgz]) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(t.expect.judged_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(t.expect.lane_rebuild_sha256).toBe(t.expect.judged_sha256);
      expect(t.expect.shared_rebuild_sha256).toBe(t.expect.judged_sha256);
      expect(t.expect.measured_micros).toBe(t.expect.calls_micros);
      expect(t.expect.unknown_calls).toBe(0);
    }
  });
  test("the committed file holds digests and counts only, no judge text", () => {
    const raw = JSON.stringify(targets);
    expect(raw).not.toMatch(/findings|"text"|citations|labels"/);
  });
  test("an unknown target or a missing flag is refused before anything is read", async () => {
    await expect(main(["--target", "nope", "--judge", "/nonexistent", "--sessions", "/nonexistent"])).rejects.toThrow("E_USAGE");
    await expect(main(["--target", "geva-589"])).rejects.toThrow("E_USAGE");
  });
});
