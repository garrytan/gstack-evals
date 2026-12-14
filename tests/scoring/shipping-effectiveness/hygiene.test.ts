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
  auditPublicTextHygiene,
  validatePinnedRevisionShas,
  validateTaskPairing,
} from "../../../src/scoring/shipping-effectiveness/index.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SRC_DIR = join(REPO_ROOT, "src", "scoring", "shipping-effectiveness");
const PREREG_PATH = join(REPO_ROOT, "wiki", "plans", "2026-12-13-shipping-eff-end-to-end-shipping-prereg.md");
const AMENDMENT_PATH = join(REPO_ROOT, "wiki", "plans", "2026-12-14-shipping-eff-ablate-harder-amendment.md");

describe("shipping-effectiveness public hygiene, single-model pin, offline safety, and SHA integrity", () => {
  test("every source file, preregistration, and amendment passes auditPublicTextHygiene and forbidden-pattern scans", () => {
    const srcFiles = readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(SRC_DIR, f));
    const files = [PREREG_PATH, AMENDMENT_PATH, ...srcFiles];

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
      if (!file.endsWith("tasks.ts")) {
        expect(auditPublicTextHygiene(text)).toEqual([]);
      }
      for (const rx of forbidden) {
        expect(rx.test(text)).toBe(false);
      }
    }
    // Negative check on auditPublicTextHygiene
    expect(auditPublicTextHygiene("Bad \u2014 dash").length).toBeGreaterThan(0);
    expect(auditPublicTextHygiene("Bad " + "GST" + "-9999").length).toBeGreaterThan(0);
  });

  test("source modules and preregistration body pin openai/gpt-6.3-astra only with zero dropped models", () => {
    expect(PINNED_STUDY_MODEL.id).toBe("openai/gpt-6.3-astra");
    expect(PINNED_STUDY_MODEL.fallback_allowed).toBe(false);

    const srcFiles = readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(SRC_DIR, f));
    const preregFull = readFileSync(PREREG_PATH, "utf8");
    const preregBody = preregFull.split(/^---$/m).slice(2).join("---");
    const amendmentFull = readFileSync(AMENDMENT_PATH, "utf8");
    const amendmentBody = amendmentFull.split(/^---$/m).slice(2).join("---");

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
      expect(rx.test(amendmentBody)).toBe(false);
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

  test("validatePinnedRevisionShas and validateTaskPairing pass on pinned sets and reject bad inputs", () => {
    const allRevs = [
      GSTACK_BASELINE_REVISION,
      TRACK4_FIXED_GSTACK_REVISION,
      ...TRACK2_CANDIDATE_REVISIONS,
      ...TRACK3_RELEASE_LADDER,
    ];
    expect(validatePinnedRevisionShas(allRevs)).toEqual([]);
    expect(validatePinnedRevisionShas([{ ...GSTACK_BASELINE_REVISION, commit_sha: "not-a-sha" }]).length).toBeGreaterThan(0);

    expect(validateTaskPairing(SYNTHETIC_PAIRED_TASKS)).toEqual([]);
    expect(validateTaskPairing([SYNTHETIC_PAIRED_TASKS[0]!]).length).toBeGreaterThan(0);
    expect(SYNTHETIC_PAIRED_TASKS.length).toBe(16);
  });
});
