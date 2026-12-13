// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GSTACK_BASELINE_REVISION,
  PINNED_STUDY_MODEL,
  SYNTHETIC_PAIRED_TASKS,
  TRACK2_CANDIDATE_REVISIONS,
  TRACK3_RELEASE_LADDER,
  TRACK4_FIXED_GSTACK_REVISION,
} from "../../../src/scoring/shipping-effectiveness/index.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SRC_DIR = join(REPO_ROOT, "src", "scoring", "shipping-effectiveness");
const PREREG_PATH = join(REPO_ROOT, "wiki", "plans", "2026-12-13-shipping-eff-end-to-end-shipping-prereg.md");

describe("shipping-effectiveness public hygiene, single-model pin, offline safety, and SHA integrity", () => {
  test("every source file and preregistration is public-safe and free of forbidden patterns or em dashes", () => {
    const srcFiles = readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(SRC_DIR, f));
    const files = [PREREG_PATH, ...srcFiles];

    const forbidden = [
      /\u2014/,
      new RegExp("\\b(?:GST|GEVA|GSTA|FOUN|ALPH)-\\d+\\b"),
      new RegExp("/" + "home/" + "user/"),
      new RegExp("~" + "/\\.capy/"),
      new RegExp("\\b" + "SEALED" + ":"),
      new RegExp("\\b(?:holdout" + "_seed|sealed" + "_seed)=", "i"),
      new RegExp("\\b(?:" + "openclaw|" + "wintermute)\\b", "i"),
    ];

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const rx of forbidden) {
        expect(rx.test(text)).toBe(false);
      }
    }
  });

  test("source modules and preregistration body pin openai/gpt-6.3-astra only with zero dropped models", () => {
    expect(PINNED_STUDY_MODEL.id).toBe("openai/gpt-6.3-astra");
    expect(PINNED_STUDY_MODEL.fallback_allowed).toBe(false);

    const srcFiles = readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(SRC_DIR, f));
    const preregFull = readFileSync(PREREG_PATH, "utf8");
    const preregBody = preregFull.split(/^---$/m).slice(2).join("---");

    const droppedModels = [
      /gpt-6\.2-sol/i,
      /gpt-6\.2-astra/i,
      /claude-opus/i,
      /gemini-4/i,
      /particle-1/i,
    ];

    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const rx of droppedModels) {
        expect(rx.test(text)).toBe(false);
      }
    }
    for (const rx of droppedModels) {
      expect(rx.test(preregBody)).toBe(false);
    }
  });

  test("offline source modules perform zero live network or provider API calls", () => {
    const srcFiles = readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(SRC_DIR, f));
    const netPatterns = [
      /\bfetch\s*\(/,
      /node:http\b/,
      /node:https\b/,
      /api\.openai\.com/,
      /api\.anthropic\.com/,
      /openrouter\.ai/,
    ];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const rx of netPatterns) {
        expect(rx.test(text)).toBe(false);
      }
    }
  });

  test("all pinned SHAs are 40-char lowercase hex and all 16 synthetic tasks form clean/defective pairs across 4 domains", () => {
    const hex40 = /^[0-9a-f]{40}$/;
    const allRevs = [
      GSTACK_BASELINE_REVISION,
      TRACK4_FIXED_GSTACK_REVISION,
      ...TRACK2_CANDIDATE_REVISIONS,
      ...TRACK3_RELEASE_LADDER,
    ];
    for (const r of allRevs) {
      expect(hex40.test(r.commit_sha)).toBe(true);
    }

    expect(SYNTHETIC_PAIRED_TASKS.length).toBe(16);
    const byPair = new Map<string, string[]>();
    const domains = new Set<string>();
    for (const t of SYNTHETIC_PAIRED_TASKS) {
      domains.add(t.domain);
      const list = byPair.get(t.pair_id) ?? [];
      list.push(t.eligibility);
      byPair.set(t.pair_id, list);
    }
    expect(domains).toEqual(new Set(["docs", "light_code", "workflow_self_repair", "interrupted_handoff"]));
    expect(byPair.size).toBe(8);
    for (const [, elig] of byPair) {
      expect(elig.sort()).toEqual(["eligible_clean", "ineligible_defective"]);
    }
  });
});
