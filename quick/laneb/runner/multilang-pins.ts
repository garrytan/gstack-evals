// Copyright (c) 2026 Garry Tan. MIT License.
// Self-contained MultiLang payload-digest hashing and pin-file authentication.
// Kept free of imports outside quick/laneb/ so remote L1 hosts (host-up) stay isolated.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** Loads and verifies a MultiLang canonical payload-digest pin file from one single buffer read
 *  (either { payload_digests }, { tasks }, or flat map), avoiding any hash-then-parse TOCTOU window. */
export function parseMultiLangPayloadPins(file: string, wantSha256: string): { file: string; sha256: string; digests: Map<string, string> } {
  if (!existsSync(file)) throw new Error(`E_USAGE MULTILANG_PAYLOAD_PINS ${file} does not exist`);
  const raw = readFileSync(file);
  const got = createHash("sha256").update(raw).digest("hex");
  if (got !== wantSha256) throw new Error(`E_USAGE MULTILANG_PAYLOAD_PINS ${file} has sha256 ${got}, not MULTILANG_PAYLOAD_PINS_SHA256 ${wantSha256}`);
  const doc = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  const digests = new Map<string, string>();
  const rawMap = (doc.payload_digests && typeof doc.payload_digests === "object" && !Array.isArray(doc.payload_digests))
    ? (doc.payload_digests as Record<string, unknown>)
    : (doc.tasks && typeof doc.tasks === "object" && !Array.isArray(doc.tasks))
      ? Object.fromEntries(Object.entries(doc.tasks as Record<string, any>).map(([k, v]) => [k, v?.payloadDigest ?? v?.payload_digest]))
      : doc;
  for (const [k, v] of Object.entries(rawMap)) {
    if (typeof v !== "string" || !/^sha256:[0-9a-f]{64}$/.test(v)) {
      throw new Error(`E_USAGE MULTILANG_PAYLOAD_PINS ${file}: invalid digest for ${k}: ${JSON.stringify(v)}`);
    }
    digests.set(k, v);
  }
  return { file, sha256: got, digests };
}

/** Canonical model-agnostic sha256 digest of a materialized MultiLang task instruction, pinned base Dockerfile,
 *  and grading specification (instruction.md, task.toml, and every file under tests/, including tests/Dockerfile
 *  which embeds the task's pinned FROM and setup lines without model-specific runtimeStages/runtimeCopy/TASK_SETUP).
 *  Identical across Opus, Sol, and Neon for the same task across both sm-unit.v1 and Harbor layouts. */
function lstatStrict(p: string) {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) throw new Error(`E_USAGE materialized MultiLang task contains symlink ${p}`);
  if (!st.isFile() && !st.isDirectory()) throw new Error(`E_USAGE materialized MultiLang task contains non-regular file ${p}`);
  return st;
}

export function multiLangPayloadDigest(dest: string): string {
  const destSt = lstatStrict(dest);
  if (!destSt.isDirectory()) throw new Error(`E_USAGE materialized MultiLang task path is not a directory: ${dest}`);
  const files: string[] = [];
  for (const top of ["instruction.md", "task.toml"]) {
    const p = join(dest, top);
    if (existsSync(p)) {
      const st = lstatStrict(p);
      if (!st.isFile()) throw new Error(`E_USAGE materialized MultiLang task entry ${p} is not a regular file`);
      files.push(top);
    }
  }
  const testsRoot = join(dest, "tests");
  if (existsSync(testsRoot)) {
    const testsSt = lstatStrict(testsRoot);
    if (!testsSt.isDirectory()) throw new Error(`E_USAGE materialized MultiLang task tests path is not a directory: ${testsRoot}`);
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name);
        const st = lstatStrict(p);
        if (st.isDirectory()) walk(p);
        else files.push(relative(dest, p));
      }
    };
    walk(testsRoot);
  }
  const h = createHash("sha256");
  for (const rel of files.sort()) {
    const fh = createHash("sha256").update(readFileSync(join(dest, rel))).digest("hex");
    h.update(`${rel}\0${fh}\n`);
  }
  return "sha256:" + h.digest("hex");
}

/** Full recursive sha256 tree digest of a materialized MultiLang task directory (covering environment/Dockerfile,
 *  instruction.md, task.toml, solution/, and tests/). Matches materialize.ts treeDigest byte for byte on regular
 *  files while refusing symlinks and special files (FIFOs/sockets/devices), and keeping quick/laneb/l1/l1.ts free
 *  of imports outside quick/laneb/. */
export function multiLangTreeDigest(dir: string): string {
  const rootSt = lstatStrict(dir);
  if (!rootSt.isDirectory()) throw new Error(`E_USAGE materialized MultiLang task path is not a directory: ${dir}`);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatStrict(p);
      if (st.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  const h = createHash("sha256");
  for (const f of files.sort()) {
    const rel = relative(dir, f);
    h.update(rel + "\0" + createHash("sha256").update(readFileSync(f)).digest("hex") + "\n");
  }
  return h.digest("hex");
}

/** Extracts the final stage's FROM image reference from a Dockerfile, skipping comments and heredoc bodies. */
export function multiLangFinalFromImage(dockerfile: string): string {
  const rawLines = dockerfile.replace(/\r\n/g, "\n").split("\n");
  let lastFrom = "";
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    let logical = trimmed;
    const heredocs: { stripTabs: boolean; tag: string }[] = [];
    const scanHeredocs = (s: string) => {
      for (const m of s.matchAll(/(?:^|\s)<<(-)?(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\2(?=\s|$)/g)) {
        heredocs.push({ stripTabs: Boolean(m[1]), tag: m[3]! });
      }
    };
    const kwInit = /^([A-Za-z]+)/.exec(trimmed)?.[1]?.toUpperCase() ?? "";
    if (kwInit === "RUN" || kwInit === "COPY") scanHeredocs(trimmed);
    while (logical.endsWith("\\") && i + 1 < rawLines.length) {
      i++;
      const nt = rawLines[i]!.trim();
      if (!nt.startsWith("#")) {
        logical = logical.slice(0, -1).trimEnd() + " " + nt;
        if (kwInit === "RUN" || kwInit === "COPY") scanHeredocs(nt);
      }
    }
    i++;
    for (const hd of heredocs) {
      while (i < rawLines.length) {
        const hline = rawLines[i]!;
        i++;
        const cmp = hd.stripTabs ? hline.replace(/^\t+/, "") : hline;
        if (cmp === hd.tag) break;
      }
    }
    if (/^FROM\s+/i.test(logical)) {
      const tokens = logical.split(/\s+/).slice(1);
      let idx = 0;
      while (idx < tokens.length && tokens[idx]!.startsWith("--")) idx++;
      if (tokens[idx]) lastFrom = tokens[idx]!;
    }
  }
  return lastFrom;
}
