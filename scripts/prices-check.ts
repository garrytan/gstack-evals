#!/usr/bin/env bun
// Copyright (c) 2026 Garry Tan. MIT License.
// bun run prices:check (workbench plan v2, section 3.1, F17): src/runner/pricing/prices.ts is the only price table, so this
// check fails on a numeric dollars-per-million-tokens literal anywhere else in src/, scripts/, lanes/ and quick/. It reads
// each TypeScript or JavaScript file as a syntax tree (ast-grep's TypeScript parser) and each JSON file as data, never as
// text, so a comment, a string or a token count does not trip it and a reformatted copy does not slip past it.
//
// A price literal is either of these:
//   - an object literal with a numeric input rate (input, in or prompt) and a numeric output rate (output, out or
//     completion), at least one of them not zero, that sits under a price name (a variable, property, field, type or
//     function whose name holds price, pricing, rate, cost, usd, dollars, mtok or tariff) or holds a fractional rate;
//   - a number bound to a name that says per million tokens (per_mtok, perMTok, per_million, usd_per_m and the like).
// Token usage objects ({ input: 0, output: 0, ... }, usage: { input: 100, output: 20 }) have no price name and whole counts,
// so they pass.
//
// Skipped: prices.ts itself; the lanes scripts/frozen-lanes.txt lists, which are edited only by a correction PR; test files
// (*.test.*, and files under a test/ or tests/ folder), whose prices are fixtures, not copies; node_modules and dot folders.
// scripts/prices-allow.txt lists the other files that may keep a literal, each with a dated reason (per-session planning
// prices, a lane another thread is editing). An allowlist entry whose file no longer holds a literal fails the check, so the
// list stays true.
//   bun scripts/prices-check.ts [--root <dir>]
// It prints "prices:check: ok, <n> files scanned" and exits 0, or one E_PRICE_LITERAL or E_PRICE_ALLOW line per finding and
// exits 2.
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const PRICE_TABLE = "src/runner/pricing/prices.ts";
export const SCANNED = ["src", "scripts", "lanes", "quick"];
const LANGS: Record<string, Lang> = { ".ts": Lang.TypeScript, ".mts": Lang.TypeScript, ".cts": Lang.TypeScript, ".tsx": Lang.Tsx, ".js": Lang.JavaScript, ".mjs": Lang.JavaScript, ".cjs": Lang.JavaScript, ".jsx": Lang.Tsx };
const INPUT_KEY = /^(input|in|prompt)$/;
const OUTPUT_KEY = /^(output|out|completion)$/;
const PRICE_WORDS = new Set(["price", "prices", "priced", "pricing", "rate", "rates", "cost", "costs", "usd", "dollar", "dollars", "mtok", "tariff"]);
/** A file that holds neither an input-rate key nor a per-million name cannot hold a price literal, so it is not parsed. */
const CANDIDATE = /\b(input|in|prompt)["'`]?\s*:|per_?m|mtok|permillion/i;
const PER_MTOK = /per_?m(tok|illion)?$|per_?m(tok|illion)?_|_?mtok$|^mtok|permtok|permillion|usd_?per_?m/i;

export interface Finding {
  code: "E_PRICE_LITERAL" | "E_PRICE_ALLOW";
  path: string;
  line: number;
  detail: string;
}

/** The lowercase words of a name: camelCase, snake_case, dotted and generic names split apart. */
export const words = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const priceName = (name: string) => words(name).some((w) => PRICE_WORDS.has(w)) || PER_MTOK.test(name);
const keyText = (key: string) => key.replace(/^["'`]|["'`]$/g, "");

function numberOf(node: SgNode | null): number | null {
  if (!node) return null;
  if (node.kind() === "number") return Number(node.text().replace(/_/g, ""));
  if (node.kind() === "unary_expression" && /^[-+]/.test(node.text())) {
    const inner = node.children().find((c) => c.kind() === "number");
    return inner ? Number(node.text().replace(/_/g, "").replace(/\s/g, "")) : null;
  }
  if (node.kind() === "parenthesized_expression" || node.kind() === "as_expression" || node.kind() === "satisfies_expression") return numberOf(node.children().find((c) => c.kind() !== "(" && c.kind() !== ")") ?? null);
  return null;
}

/** Every name above a node that could say what it holds: keys, variables and their types, fields, assignment targets, functions and casts. */
function contextNames(node: SgNode): string[] {
  const names: string[] = [];
  for (let p = node.parent(); p; p = p.parent()) {
    const kind = p.kind();
    if (kind === "pair") names.push(keyText(p.field("key")?.text() ?? ""));
    else if (kind === "variable_declarator" || kind === "public_field_definition" || kind === "field_definition" || kind === "property_signature") names.push(p.field("name")?.text() ?? "", p.field("type")?.text() ?? "");
    else if (kind === "assignment_expression") names.push(p.field("left")?.text() ?? "");
    else if (kind === "function_declaration" || kind === "method_definition" || kind === "generator_function_declaration") names.push(p.field("name")?.text() ?? "", p.field("return_type")?.text() ?? "");
    else if (kind === "as_expression" || kind === "satisfies_expression") names.push(p.children().at(-1)?.text() ?? "");
  }
  return names.filter(Boolean);
}

function isPriceRow(pairs: [string, number | null][], context: string[]): boolean {
  const rates = pairs.filter((p): p is [string, number] => p[1] !== null);
  const input = rates.filter(([k]) => INPUT_KEY.test(k));
  const output = rates.filter(([k]) => OUTPUT_KEY.test(k));
  if (!input.length || !output.length || ![...input, ...output].some(([, v]) => v !== 0)) return false;
  return context.some(priceName) || rates.some(([, v]) => !Number.isInteger(v));
}

/** Price literals in one TypeScript or JavaScript source. */
export function scanSource(path: string, text: string, lang: Lang): Finding[] {
  const root = parse(lang, text).root();
  const out: Finding[] = [];
  const hit = (node: SgNode, detail: string) => out.push({ code: "E_PRICE_LITERAL", path, line: node.range().start.line + 1, detail });
  const nodes: SgNode[] = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    nodes.push(n);
    stack.push(...n.children());
  }
  for (const obj of nodes.filter((n) => n.kind() === "object")) {
    const pairs = obj.children().filter((c) => c.kind() === "pair").map((p) => [keyText(p.field("key")?.text() ?? ""), numberOf(p.field("value"))] as [string, number | null]);
    if (isPriceRow(pairs, contextNames(obj))) hit(obj, "a per-token price row " + obj.text().replace(/\s+/g, " ").slice(0, 120));
  }
  const bindings = new Set(["pair", "variable_declarator", "public_field_definition", "field_definition", "assignment_expression"]);
  for (const node of nodes.filter((n) => bindings.has(String(n.kind())))) {
    {
      const kind = String(node.kind());
      const name = kind === "pair" ? keyText(node.field("key")?.text() ?? "") : kind === "assignment_expression" ? node.field("left")?.text() ?? "" : node.field("name")?.text() ?? node.field("property")?.text() ?? "";
      const value = numberOf(node.field(kind === "assignment_expression" ? "right" : "value"));
      if (value !== null && value !== 0 && PER_MTOK.test(name.split(".").at(-1)!)) hit(node, "a per-million-token price " + node.text().replace(/\s+/g, " ").slice(0, 120));
    }
  }
  return out;
}

/** Price literals in one JSON document, located by JSON pointer (line 0: JSON.parse keeps no positions). */
export function scanJson(path: string, text: string): Finding[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const out: Finding[] = [];
  const walk = (value: unknown, keys: string[]) => {
    if (Array.isArray(value)) return value.forEach((v, i) => walk(v, [...keys, String(i)]));
    if (!value || typeof value !== "object") return;
    const entries = Object.entries(value as Record<string, unknown>);
    const pairs = entries.map(([k, v]) => [k, typeof v === "number" ? v : null] as [string, number | null]);
    if (isPriceRow(pairs, keys)) out.push({ code: "E_PRICE_LITERAL", path, line: 0, detail: "a per-token price row at /" + keys.join("/") });
    for (const [k, v] of entries) {
      if (typeof v === "number" && v !== 0 && PER_MTOK.test(k)) out.push({ code: "E_PRICE_LITERAL", path, line: 0, detail: "a per-million-token price at /" + [...keys, k].join("/") });
      walk(v, [...keys, k]);
    }
  };
  walk(data, []);
  return out;
}

const listed = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean) : []);

/** The allowlist: one repo-relative file path per line, then a # comment with its date and reason. */
export function readAllow(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const path = join(root, "scripts", "prices-allow.txt");
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([^#\s]+)\s*#\s*(\S.*)$/.exec(line);
    if (m) out.set(m[1]!, m[2]!);
  }
  return out;
}

const isTest = (rel: string) => /(^|\/)(tests?)\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);

function walkFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkFiles(root, full, out);
    else out.push(relative(root, full).split(sep).join("/"));
  }
}

export function checkPrices(root: string): { files: number; findings: Finding[] } {
  const frozen = new Set(listed(join(root, "scripts", "frozen-lanes.txt")));
  const allow = readAllow(root);
  const files: string[] = [];
  for (const top of SCANNED) walkFiles(root, join(root, top), files);
  const scanned = files.filter((rel) => {
    if (rel === PRICE_TABLE || isTest(rel)) return false;
    const lane = /^lanes\/([^/]+)\//.exec(rel)?.[1];
    return !(lane && frozen.has(lane));
  });
  const findings: Finding[] = [];
  const hitFiles = new Set<string>();
  let count = 0;
  for (const rel of scanned) {
    const ext = rel.slice(rel.lastIndexOf("."));
    const lang = LANGS[ext];
    if (!lang && ext !== ".json") continue;
    count++;
    const text = readFileSync(join(root, rel), "utf8");
    if (!CANDIDATE.test(text)) continue;
    const found = lang ? scanSource(rel, text, lang) : scanJson(rel, text);
    if (!found.length) continue;
    hitFiles.add(rel);
    if (!allow.has(rel)) findings.push(...found.sort((a, b) => a.line - b.line));
  }
  for (const [rel, reason] of allow) {
    if (!hitFiles.has(rel)) findings.push({ code: "E_PRICE_ALLOW", path: rel, line: 0, detail: "scripts/prices-allow.txt lists it (" + reason + "), but it holds no price literal the check would flag; remove the entry" });
  }
  return { files: count, findings };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const root = at >= 0 && args[at + 1] ? args[at + 1]! : process.cwd();
  const { files, findings } = checkPrices(root);
  for (const f of findings) {
    const where = f.line ? f.path + ":" + f.line : f.path;
    console.error(f.code + " " + where + ": " + f.detail + (f.code === "E_PRICE_LITERAL" ? "; read the rate from " + PRICE_TABLE + " (chatPrice, priceAt or maxPriceOverWindow), or list the file in scripts/prices-allow.txt with a dated reason" : ""));
  }
  if (findings.length) process.exit(2);
  console.log("prices:check: ok, " + files + " files scanned");
}
