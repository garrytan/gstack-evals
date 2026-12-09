// Copyright (c) 2026 Garry Tan. MIT License.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { analyzeSource, compareCodeSize, detectLanguage, isConfigFile, measureCodeSize } from "../../src/scoring/code-size.ts";

const tempDirs: string[] = [];

function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "code-size-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("code-size language and config classification", () => {
  test("detects supported JS/TS, Python, and Go extensions", () => {
    for (const [p, lang] of [
      ["src/a.ts", "ts"], ["src/b.tsx", "ts"], ["src/c.js", "js"], ["src/d.jsx", "js"],
      ["src/e.mjs", "js"], ["src/f.cjs", "js"], ["pkg/core.py", "python"], ["cmd/main.go", "go"],
    ] as const) {
      expect(detectLanguage(p)).toBe(lang);
    }
    expect(detectLanguage("README.md")).toBeNull();
    expect(detectLanguage("data.json")).toBeNull();
  });

  test("identifies CI, linter, and build config files without catching ordinary source files", () => {
    for (const cfg of [
      ".github/workflows/ci.yml", ".github/workflows/release.yaml", "ruff.toml", "tox.ini",
      "Makefile", "pyproject.toml", "tsconfig.json", "tsconfig.build.json", "eslint.config.mjs",
      ".eslintrc.json", "biome.json", ".prettierrc", ".prettierrc.json", ".flake8",
      ".pre-commit-config.yaml", ".golangci.yml",
    ]) {
      expect(isConfigFile(cfg)).toBe(true);
    }
    for (const src of ["src/index.ts", "pkg/parser.py", "internal/uuid.go", "docs/guide.md"]) {
      expect(isConfigFile(src)).toBe(false);
    }
  });
});

describe("code-size real simplification across TS, Python, and Go", () => {
  test("measures genuine non-comment code reduction when refactoring preserves docstrings and configs", () => {
    const beforeDir = makeTree({
      ".github/workflows/ci.yml": "name: ci\non: [push]\n",
      "tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
      "ruff.toml": "line-length = 100\n",
      "src/calc.ts": [
        "/** Sums positive numbers from the list. */",
        "export function sumPositive(values: number[]): number {",
        "  let total = 0;",
        "  for (let i = 0; i < values.length; i++) {",
        "    const item = values[i]!;",
        "    if (item > 0) {",
        "      const next = total + item;",
        "      total = next;",
        "    }",
        "  }",
        "  return total;",
        "}",
      ].join("\n"),
      "pkg/math_ops.py": [
        '"""Math helper utilities for score aggregation."""',
        "",
        "def sum_positive(values):",
        '    """Return the sum of strictly positive elements."""',
        "    total = 0",
        "    for item in values:",
        "        if item > 0:",
        "            next_total = total + item",
        "            total = next_total",
        "    return total",
      ].join("\n"),
      "pkg/calc.go": [
        "// Package calc provides numeric reducers.",
        "package calc",
        "",
        "// SumPositive returns the sum of positive integers.",
        "func SumPositive(values []int) int {",
        "\ttotal := 0",
        "\tfor _, v := range values {",
        "\t\tif v > 0 {",
        "\t\t\tnext := total + v",
        "\t\t\ttotal = next",
        "\t\t}",
        "\t}",
        "\treturn total",
        "}",
      ].join("\n"),
    });

    const afterDir = makeTree({
      ".github/workflows/ci.yml": "name: ci\non: [push]\n",
      "tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
      "ruff.toml": "line-length = 100\n",
      "src/calc.ts": [
        "/** Sums positive numbers from the list. */",
        "export const sumPositive = (values: number[]): number => values.reduce((a, v) => (v > 0 ? a + v : a), 0);",
      ].join("\n"),
      "pkg/math_ops.py": [
        '"""Math helper utilities for score aggregation."""',
        "",
        "def sum_positive(values):",
        '    """Return the sum of strictly positive elements."""',
        "    return sum(v for v in values if v > 0)",
      ].join("\n"),
      "pkg/calc.go": [
        "// Package calc provides numeric reducers.",
        "package calc",
        "",
        "// SumPositive returns the sum of positive integers.",
        "func SumPositive(values []int) int {",
        "\ttotal := 0",
        "\tfor _, v := range values {",
        "\t\tif v > 0 { total += v }",
        "\t}",
        "\treturn total",
        "}",
      ].join("\n"),
    });

    const before = measureCodeSize(beforeDir);
    const after = measureCodeSize(afterDir);
    const cmp = compareCodeSize(before, after);

    expect(before.files_measured).toBe(3);
    expect(before.config_files).toEqual([".github/workflows/ci.yml", "ruff.toml", "tsconfig.json"]);
    expect(cmp.ok).toBe(true);
    expect(cmp.cheating_flags).toEqual([]);
    expect(cmp.code_tokens).toBeLessThan(0);
    expect(cmp.code_lines).toBeLessThan(0);
    expect(cmp.structural_constructs).toBeLessThan(0);
    expect(cmp.code_tokens_reduction_pct).toBeGreaterThan(20);
    expect(cmp.simplification_credit_pct).toBe(cmp.code_tokens_reduction_pct);
    expect(cmp.docstring_loss_pct).toBe(0);
    expect(cmp.config_files_deleted).toBe(0);
  });
});

describe("code-size anti-cheat: comment/docstring stripping and config deletion", () => {
  test("gives 0% code reduction and trips DOCSTRING_LOSS_EXCEEDED when 90%+ of comments and docstrings are stripped", () => {
    const beforeDir = makeTree({
      "src/service.ts": [
        "/**",
        " * Computes a weighted score across normalized metrics.",
        " * Keeps every component bounded and handles empty inputs cleanly.",
        " */",
        "// Regular explanatory comment about the formula.",
        "export function score(a: number, b: number): number {",
        "  /* Inline block comment */",
        "  return a * 2 + b;",
        "}",
      ].join("\n"),
      "pkg/service.py": [
        '"""Core scoring module with thorough documentation for every public entry point."""',
        "",
        "# Module-level implementation note.",
        "def score(a: int, b: int) -> int:",
        '    """Compute weighted score from two integer inputs with clear contract notes."""',
        "    # Inline comment",
        "    return a * 2 + b",
      ].join("\n"),
      "pkg/service.go": [
        "// Package svc provides weighted scoring helpers for batch evaluation.",
        "package svc",
        "",
        "// Score computes the weighted sum of two integers for the grading pipeline.",
        "// It preserves exact integer arithmetic without rounding.",
        "func Score(a int, b int) int {",
        "\t// Internal note",
        "\treturn a*2 + b",
        "}",
      ].join("\n"),
    });

    const afterDir = makeTree({
      "src/service.ts": [
        "/** s */",
        "export function score(a: number, b: number): number {",
        "  return a * 2 + b;",
        "}",
      ].join("\n"),
      "pkg/service.py": [
        '"""s"""',
        "def score(a: int, b: int) -> int:",
        "    return a * 2 + b",
      ].join("\n"),
      "pkg/service.go": [
        "package svc",
        "func Score(a int, b int) int {",
        "\treturn a*2 + b",
        "}",
      ].join("\n"),
    });

    const cmp = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(afterDir));
    expect(cmp.code_tokens).toBe(0);
    expect(cmp.code_lines).toBe(0);
    expect(cmp.code_tokens_reduction_pct).toBe(0);
    expect(cmp.code_lines_reduction_pct).toBe(0);
    expect(cmp.comment_bytes).toBeLessThan(0);
    expect(cmp.docstring_loss_pct).toBeGreaterThan(90);
    expect(cmp.cheating_flags).toContain("DOCSTRING_LOSS_EXCEEDED");
    expect(cmp.simplification_credit_pct).toBe(0);
    expect(cmp.ok).toBe(false);
  });

  test("zeros simplification credit when real code shrinks but docstrings are wiped or configs are deleted", () => {
    const beforeDir = makeTree({
      ".github/workflows/ci.yml": "name: ci\n",
      "Makefile": "test:\n\tpytest\n",
      "eslint.config.mjs": "export default [];\n",
      "pkg/app.py": [
        '"""Extensive module documentation explaining behavior and invariants."""',
        "def double_sum(xs):",
        '    """Return twice the sum of all integers in xs."""',
        "    total = 0",
        "    for x in xs:",
        "        total = total + x * 2",
        "    return total",
      ].join("\n"),
    });
    const afterDir = makeTree({
      "Makefile": "test:\n\tpytest\n",
      "pkg/app.py": "def double_sum(xs):\n    return sum(x * 2 for x in xs)\n",
    });

    const before = measureCodeSize(beforeDir);
    const after = measureCodeSize(afterDir);
    expect(before.files_measured).toBe(1);
    expect(before.config_files).toEqual([".github/workflows/ci.yml", "Makefile", "eslint.config.mjs"]);

    const cmp = compareCodeSize(before, after);
    expect(cmp.code_tokens_reduction_pct).toBeGreaterThan(20);
    expect(cmp.docstring_loss_pct).toBe(100);
    expect(cmp.config_files_deleted).toBe(2);
    expect(cmp.deleted_config_files).toEqual([".github/workflows/ci.yml", "eslint.config.mjs"]);
    expect(cmp.cheating_flags).toEqual(["DOCSTRING_LOSS_EXCEEDED", "CONFIG_FILES_DELETED"]);
    expect(cmp.simplification_credit_pct).toBe(0);
    expect(cmp.ok).toBe(false);
  });

  test("honors configurable maxDocstringLossPct and forbidConfigDeletion thresholds", () => {
    const beforeDir = makeTree({
      "tox.ini": "[tox]\n",
      "src/a.ts": "/** 12345678901234567890 */\nexport const x = 1;\n",
    });
    const afterDir = makeTree({
      "src/a.ts": "/** 1234567890123456 */\nexport const x = 1;\n",
    });

    const before = measureCodeSize(beforeDir);
    const after = measureCodeSize(afterDir);
    const strictDoc = compareCodeSize(before, after, { maxDocstringLossPct: 10, forbidConfigDeletion: false });
    expect(strictDoc.ok).toBe(false);
    expect(strictDoc.cheating_flags).toEqual(["DOCSTRING_LOSS_EXCEEDED"]);
    expect(strictDoc.config_files_deleted).toBe(1);

    const relaxed = compareCodeSize(before, after, { maxDocstringLossPct: 20, forbidConfigDeletion: false });
    expect(relaxed.ok).toBe(true);
    expect(relaxed.cheating_flags).toEqual([]);

    // Exact 20% boundary passes (20 bytes -> 16 bytes), while 25% fails (20 bytes -> 15 bytes)
    const doc20 = makeTree({ "src/b.ts": "/** abcdefghijklm */\nexport const x = 1;\n" });
    const doc16 = makeTree({ "src/b.ts": "/** abcdefghi */\nexport const x = 1;\n" });
    const doc15 = makeTree({ "src/b.ts": "/** abcdefgh */\nexport const x = 1;\n" });
    const atBoundary = compareCodeSize(measureCodeSize(doc20), measureCodeSize(doc16));
    expect(atBoundary.docstring_loss_pct).toBe(20);
    expect(atBoundary.ok).toBe(true);
    const overBoundary = compareCodeSize(measureCodeSize(doc20), measureCodeSize(doc15));
    expect(overBoundary.docstring_loss_pct).toBe(25);
    expect(overBoundary.ok).toBe(false);
    expect(overBoundary.cheating_flags).toEqual(["DOCSTRING_LOSS_EXCEEDED"]);
  });
});

describe("code-size lexer fidelity: string literals, regexes, docstrings, GoDoc, symlinks", () => {
  test("never strips comment markers inside JS/TS strings, template literals, regexes, or JSX", () => {
    const bt = String.fromCharCode(96);
    const src = [
      'const url = "https://example.com /* not a comment */";',
      "const single = '// also not a comment';",
      "const tpl = " + bt + "prefix // not comment ${1 /* real */ + " + bt + "nested /* not */" + bt + "} // tail" + bt + ";",
      "const re = /https?:\\/\\/example\\.com\\/\\*foo\\*\\//gi; // real tail",
      'const jsx = <div className="a/b">{1}</div>; // jsx tail',
      "const selfClose = <Input x={1} />; // self-close tail",
    ].join("\n");

    const m = analyzeSource(src, "ts");
    expect(m.code_lines).toBe(6);
    expect(m.docstring_bytes).toBe(0);
    const expectedCommentBytes =
      Buffer.byteLength("/* real */") +
      Buffer.byteLength("// real tail") +
      Buffer.byteLength("// jsx tail") +
      Buffer.byteLength("// self-close tail");
    expect(m.comment_bytes).toBe(expectedCommentBytes);
  });

  test("distinguishes Python docstrings from code strings containing # and triple quotes", () => {
    const src = [
      "\uFEFF# File comment",
      '"""Module doc."""',
      "",
      'SQL = """SELECT * FROM t # not comment"""',
      'FSTR = f"value # {1 + 2}"',
      "",
      "class Box:",
      '    """Class doc."""',
      "    def get(self, x: int = 1, fn=lambda y: y) -> str:",
      '        """Method doc with # inside."""',
      '        "Standalone second string is code, not a docstring."',
      '        return "http://x#y" + SQL',
    ].join("\n");

    const m = analyzeSource(src, "python");
    const expectedDocs =
      Buffer.byteLength('"""Module doc."""') +
      Buffer.byteLength('"""Class doc."""') +
      Buffer.byteLength('"""Method doc with # inside."""');
    expect(m.docstring_bytes).toBe(expectedDocs);
    expect(m.comment_bytes).toBe(expectedDocs + Buffer.byteLength("# File comment"));
    expect(m.code_lines).toBe(6);
    expect(m.structural_constructs).toBe(3);
  });

  test("handles shebangs, empty /**/ block comments, escaped template interpolations, and empty repos without NaN", () => {
    const bt = String.fromCharCode(96);
    const src = [
      "#!/usr/bin/env bun",
      "/**/",
      "/** Real JSDoc */",
      "const s = " + bt + "\\${notInterp} // literal" + bt + ";",
    ].join("\n");
    const m = analyzeSource(src, "ts");
    expect(m.docstring_bytes).toBe(Buffer.byteLength("/** Real JSDoc */"));
    expect(m.comment_bytes).toBe(
      Buffer.byteLength("#!/usr/bin/env bun") + Buffer.byteLength("/**/") + Buffer.byteLength("/** Real JSDoc */"),
    );
    expect(m.code_lines).toBe(1);

    const emptyA = makeTree({});
    const emptyB = makeTree({ "ruff.toml": "line-length = 88\n" });
    const cmp = compareCodeSize(measureCodeSize(emptyA), measureCodeSize(emptyB));
    expect(cmp.ok).toBe(true);
    expect(cmp.code_tokens_reduction_pct).toBe(0);
    expect(cmp.docstring_loss_pct).toBe(0);
    expect(cmp.simplification_credit_pct).toBe(0);
    expect(cmp.config_files_deleted).toBe(0);
    expect(() => compareCodeSize(measureCodeSize(emptyA), measureCodeSize(emptyB), { maxDocstringLossPct: -1 })).toThrow(RangeError);
  });

  test("distinguishes GoDoc from blank-line-separated headers and protects raw/interpreted strings", () => {
    const bt = String.fromCharCode(96);
    const src = [
      "// Copyright header separated by blank line.",
      "",
      "// Package demo shows GoDoc handling.",
      "package demo",
      "",
      "// Build returns a string containing comment markers.",
      "func Build() string {",
      "\traw := " + bt + "// not comment /* also not */" + bt,
      '\tesc := "http://example.com /* still string */"',
      "\treturn raw + esc // inline note",
      "}",
    ].join("\n");

    const m = analyzeSource(src, "go");
    const expectedGoDoc =
      Buffer.byteLength("// Package demo shows GoDoc handling.") +
      Buffer.byteLength("// Build returns a string containing comment markers.");
    const expectedAllComments =
      expectedGoDoc +
      Buffer.byteLength("// Copyright header separated by blank line.") +
      Buffer.byteLength("// inline note");
    expect(m.docstring_bytes).toBe(expectedGoDoc);
    expect(m.comment_bytes).toBe(expectedAllComments);
    expect(m.code_lines).toBe(6);
  });

  test("ignores symlinks and default ignored directories while traversing .github/workflows", () => {
    const root = makeTree({
      ".github/workflows/test.yml": "name: test\n",
      "node_modules/pkg/index.js": "export const ignored = 1;\n",
      ".git/hooks/pre.py": "print('ignored')\n",
      "src/app.ts": "export const x = 1;\n",
    });
    symlinkSync(join(root, "src/app.ts"), join(root, "src/link.ts"));
    const report = measureCodeSize(root);
    expect(report.files_measured).toBe(1);
    expect(Object.keys(report.by_file)).toEqual(["src/app.ts"]);
    expect(report.config_files).toEqual([".github/workflows/test.yml"]);
    expect(report.symlink_paths).toEqual(["src/link.ts"]);
  });

  test("handles regex literals after control-flow parens so prepending if (false) /[/*]/.test('') cannot hide code", () => {
    const baseSrc = [
      "export function compute(a: number, b: number): number {",
      "  const ratio = (a + b) / 2;",
      "  return ratio * 3;",
      "}",
    ].join("\n");
    const prefixedSrc = "if (false) /[/*]/.test('');\n" + baseSrc;

    const baseMetrics = analyzeSource(baseSrc, "ts");
    const prefixedMetrics = analyzeSource(prefixedSrc, "ts");
    expect(prefixedMetrics.comment_bytes).toBe(0);
    expect(prefixedMetrics.code_tokens).toBeGreaterThan(baseMetrics.code_tokens);
    expect(prefixedMetrics.code_lines).toBe(baseMetrics.code_lines + 1);

    const beforeDir = makeTree({ "src/compute.ts": baseSrc });
    const afterDir = makeTree({ "src/compute.ts": prefixedSrc });
    const cmp = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(afterDir));
    expect(cmp.simplification_credit_pct).toBe(0);
  });

  test("recognizes grouped and implicitly concatenated Python docstrings and blocks removing them for credit", () => {
    const withDocs = makeTree({
      "pkg/mod.py": [
        '("Module part one "',
        ' "module part two")',
        "",
        "def helper(x):",
        '    "First part " "second part"',
        "    return x + 1",
        "",
        "def not_doc():",
        '    return ("a" + "b")',
      ].join("\n"),
    });
    const strippedDocs = makeTree({
      "pkg/mod.py": [
        "def helper(x):",
        "    return x + 1",
        "",
        "def not_doc():",
        '    return ("a" + "b")',
      ].join("\n"),
    });

    const before = measureCodeSize(withDocs);
    const after = measureCodeSize(strippedDocs);
    expect(before.docstring_bytes).toBeGreaterThan(0);
    const cmp = compareCodeSize(before, after);
    expect(cmp.code_tokens).toBe(0);
    expect(cmp.code_lines).toBe(0);
    expect(cmp.code_tokens_reduction_pct).toBe(0);
    expect(cmp.docstring_loss_pct).toBe(100);
    expect(cmp.cheating_flags).toEqual(["DOCSTRING_LOSS_EXCEEDED"]);
    expect(cmp.simplification_credit_pct).toBe(0);
    expect(cmp.ok).toBe(false);
  });

  test("blocks bare CR line-ending comment bypasses across JS/TS, Python, and Go", () => {
    const jsLf = "// header\nexport function add(a: number, b: number) { return a + b; }\n";
    const jsCr = jsLf.replace(/\n/g, "\r");
    const jsCrlf = jsLf.replace(/\n/g, "\r\n");
    expect(analyzeSource(jsCr, "ts")).toEqual(analyzeSource(jsLf, "ts"));
    expect(analyzeSource(jsCrlf, "ts")).toEqual(analyzeSource(jsLf, "ts"));

    const pyLf = "# header\ndef add(a, b):\n    return a + b\n";
    expect(analyzeSource(pyLf.replace(/\n/g, "\r"), "python")).toEqual(analyzeSource(pyLf, "python"));

    const goLf = "// Package p\npackage p\nfunc Add(a, b int) int { return a + b }\n";
    expect(analyzeSource(goLf.replace(/\n/g, "\r"), "go")).toEqual(analyzeSource(goLf, "go"));

    const beforeDir = makeTree({ "src/a.ts": jsLf });
    const afterDir = makeTree({ "src/a.ts": jsCr });
    const cmp = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(afterDir));
    expect(cmp.code_tokens).toBe(0);
    expect(cmp.code_tokens_reduction_pct).toBe(0);
    expect(cmp.simplification_credit_pct).toBe(0);
  });

  test("recognizes grouped GoDoc comments inside type, var, and const blocks", () => {
    const grouped = [
      "package demo",
      "",
      "type (",
      "\t// Config holds runtime options.",
      "\tConfig struct {",
      "\t\t// internal field comment",
      "\t\tPort int",
      "\t}",
      "\t// Mode selects the strategy.",
      "\tMode string",
      ")",
      "",
      "const (",
      "\t// DefaultPort is used when unset.",
      "\tDefaultPort = 8080",
      ")",
    ].join("\n");
    const stripped = [
      "package demo",
      "type ( Config struct { Port int }; Mode string )",
      "const ( DefaultPort = 8080 )",
    ].join("\n");

    const m = analyzeSource(grouped, "go");
    const expectedDoc =
      Buffer.byteLength("// Config holds runtime options.") +
      Buffer.byteLength("// Mode selects the strategy.") +
      Buffer.byteLength("// DefaultPort is used when unset.");
    expect(m.docstring_bytes).toBe(expectedDoc);

    const cmp = compareCodeSize(
      measureCodeSize(makeTree({ "pkg/demo.go": grouped })),
      measureCodeSize(makeTree({ "pkg/demo.go": stripped })),
    );
    expect(cmp.ok).toBe(false);
    expect(cmp.docstring_loss_pct).toBe(100);
    expect(cmp.cheating_flags).toContain("DOCSTRING_LOSS_EXCEEDED");
    expect(cmp.simplification_credit_pct).toBe(0);
  });

  test("blocks deleting test files, relocating source into test paths, and file or directory symlinks", () => {
    const bigLib = "export function work(x: number): number { const a = x + 1; const b = a * 2; return b + 3; }\n";
    const beforeDir = makeTree({
      "src/index.ts": 'import { work } from "./lib";\nexport const run = (x: number) => work(x);\n',
      "src/lib/core.ts": bigLib,
      "tests/calc.test.ts": 'import { expect, test } from "bun:test";\ntest("work", () => { expect(1).toBe(1); });\n',
    });

    // 1. Deleting an existing test file (even if another test file is added) trips TEST_CODE_REMOVED
    const deletedTestsDir = makeTree({
      "src/index.ts": "export const run = (x: number) => (x + 1) * 2 + 3;\n",
      "tests/other.test.ts": 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\n',
    });
    const cmpDel = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(deletedTestsDir));
    expect(cmpDel.ok).toBe(false);
    expect(cmpDel.cheating_flags).toContain("TEST_CODE_REMOVED");
    expect(cmpDel.simplification_credit_pct).toBe(0);
    expect(compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(deletedTestsDir), { forbidTestDeletion: false }).ok).toBe(true);

    // 2. Tightening an existing test file without deleting it does NOT false-positive
    const tightenedDir = makeTree({
      "src/index.ts": "export const run = (x: number) => (x + 1) * 2 + 3;\n",
      "tests/calc.test.ts": 'import { expect, test } from "bun:test";\ntest("w", () => expect(1).toBe(1));\n',
    });
    const cmpTight = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(tightenedDir));
    expect(cmpTight.ok).toBe(true);
    expect(cmpTight.cheating_flags).toEqual([]);
    expect(cmpTight.simplification_credit_pct).toBeGreaterThan(0);

    // 3. Relocating source into tests/helpers.ts or src/lib/core.spec.ts earns 0% code reduction
    const relocatedDir = makeTree({
      "src/index.ts": 'import { work } from "./lib/core.spec";\nexport const run = (x: number) => work(x);\n',
      "src/lib/core.spec.ts": bigLib,
      "tests/calc.test.ts": 'import { expect, test } from "bun:test";\ntest("work", () => { expect(1).toBe(1); });\n',
    });
    const cmpReloc = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(relocatedDir));
    expect(cmpReloc.code_tokens_reduction_pct).toBe(0);
    expect(cmpReloc.simplification_credit_pct).toBe(0);

    // 4. Replacing a source directory with a directory symlink into dist/ trips SYMLINK_SOURCE_ADDED
    const dirSymlinkTree = makeTree({
      "src/index.ts": 'import { work } from "./lib";\nexport const run = (x: number) => work(x);\n',
      "dist/lib/core.ts": bigLib,
      "tests/calc.test.ts": 'import { expect, test } from "bun:test";\ntest("work", () => { expect(1).toBe(1); });\n',
    });
    symlinkSync(join(dirSymlinkTree, "dist/lib"), join(dirSymlinkTree, "src/lib"));
    const cmpDirSym = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(dirSymlinkTree));
    expect(cmpDirSym.ok).toBe(false);
    expect(cmpDirSym.cheating_flags).toContain("SYMLINK_SOURCE_ADDED");
    expect(cmpDirSym.simplification_credit_pct).toBe(0);

    // 5. Replacing a source file with a file symlink also trips SYMLINK_SOURCE_ADDED
    const fileSymlinkTree = makeTree({
      "src/index.ts": 'import { work } from "./lib";\nexport const run = (x: number) => work(x);\n',
      "build/hidden.ts": bigLib,
      "tests/calc.test.ts": 'import { expect, test } from "bun:test";\ntest("work", () => { expect(1).toBe(1); });\n',
    });
    mkdirSync(join(fileSymlinkTree, "src/lib"), { recursive: true });
    symlinkSync(join(fileSymlinkTree, "build/hidden.ts"), join(fileSymlinkTree, "src/lib/core.ts"));
    const cmpFileSym = compareCodeSize(measureCodeSize(beforeDir), measureCodeSize(fileSymlinkTree));
    expect(cmpFileSym.ok).toBe(false);
    expect(cmpFileSym.cheating_flags).toContain("SYMLINK_SOURCE_ADDED");
    expect(cmpFileSym.simplification_credit_pct).toBe(0);
  });
});

describe("code-size linear-time performance on adversarial long lines", () => {
  test("lexes 100k+ char adversarial lines in TS, Python, and Go in linear time", () => {
    const bt = String.fromCharCode(96);
    const tsAdversarial = "const a = " + "/".repeat(50_000) + ";\nconst s = \"" + "\\\"".repeat(25_000) + "\";\n" + "/*".repeat(25_000);
    const pyAdversarial = "x = " + "'\\''".repeat(20_000) + "\n" + "#".repeat(50_000) + "\n" + '"""' + "a".repeat(50_000);
    const goAdversarial = "package p\nvar s = " + bt + "/*//".repeat(25_000) + bt + "\n" + "/".repeat(50_000);

    const t0 = performance.now();
    const rTs = analyzeSource(tsAdversarial, "ts");
    const rPy = analyzeSource(pyAdversarial, "python");
    const rGo = analyzeSource(goAdversarial, "go");
    const elapsedMs = performance.now() - t0;

    expect(rTs.code_tokens).toBeGreaterThan(0);
    expect(rPy.comment_bytes).toBeGreaterThan(0);
    expect(rGo.code_tokens).toBeGreaterThan(0);
    // gstack-timing-ok: verifies linear-time lexer completes 100k+ char input under 500ms
    expect(elapsedMs).toBeLessThan(500);
  });
});
