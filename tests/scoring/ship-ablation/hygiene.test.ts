// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditPublicTextHygiene } from "../../../src/scoring/ship-ablation/index.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SRC_DIR = join(REPO_ROOT, "src", "scoring", "ship-ablation");
const PREREG_PATH = join(
  REPO_ROOT,
  "wiki",
  "plans",
  "2026-12-14-ship-component-ablation-v1-111-3-prereg.md",
);

describe("ship-ablation public hygiene and offline network isolation", () => {
  test("every source file and preregistration passes public-repo hygiene scans", () => {
    const srcFiles = readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(SRC_DIR, f));
    const files = [PREREG_PATH, ...srcFiles];

    const forbidden = [
      /\u2014/,
      new RegExp("\\b(?:GST|GEVA|GSTA|FOUN|ALPH|GBEV|HARN|GBRA)-\\d+\\b"),
      new RegExp("\\b(?:IMPACT|RESEARCH|REVIEW|FINISH)-\\d{5,}\\b"),
      new RegExp("/" + "home/" + "user/"),
      new RegExp("~" + "/\\.capy/"),
      new RegExp("drive" + "://"),
      new RegExp("\\b" + "SEALED" + ":"),
      new RegExp("\\b(?:holdout" + "_seed|sealed" + "_seed)=", "i"),
      new RegExp("\\bR(?:1[0-9]{2}|[2-9][0-9])\\b"),
    ];

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(auditPublicTextHygiene(text)).toEqual([]);
      for (const rx of forbidden) {
        expect(rx.test(text)).toBe(false);
      }
    }

    expect(auditPublicTextHygiene("Bad \u2014 dash")).toContain("em_dash_found");
    expect(auditPublicTextHygiene("Bad " + "GST" + "-9999")).toContain(
      "internal_thread_or_issue_code_found",
    );
    expect(auditPublicTextHygiene("Bad " + "GEVA" + "-999")).toContain(
      "internal_thread_or_issue_code_found",
    );
    expect(auditPublicTextHygiene("Bad " + "IMPACT" + "-123456")).toContain(
      "internal_campaign_code_found",
    );
    expect(auditPublicTextHygiene("Path /" + "home/" + "user/secret.txt")).toContain(
      "local_or_drive_path_found",
    );
    expect(auditPublicTextHygiene("Marker " + "SEALED" + ": answer")).toContain(
      "sealed_marker_found",
    );
    expect(auditPublicTextHygiene("Key " + "holdout_" + "seed=42")).toContain(
      "seed_marker_found",
    );
    expect(auditPublicTextHygiene("Policy R" + "152 baseline")).toContain(
      "internal_rule_number_found",
    );
  });

  test("offline source modules make zero live network or provider API calls", () => {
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
});
