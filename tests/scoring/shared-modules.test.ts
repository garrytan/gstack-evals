// Copyright (c) 2026 Garry Tan. MIT License.
// The shared scoring modules (workbench plan section 3.3) stand alone: none imports from lanes/, so a frozen lane's files
// can never change what they compute.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SHARED = ["agreement.ts", "blind.ts", "journal-spend.ts", "quote.ts", "reply-json.ts", "stop.ts"];

test("no shared scoring module imports from lanes/", () => {
  for (const f of SHARED) {
    const src = readFileSync(join(import.meta.dir, "../../src/scoring", f), "utf8");
    const imports = [...src.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
    expect(imports.filter((i) => i.includes("lanes/"))).toEqual([]);
  }
});
