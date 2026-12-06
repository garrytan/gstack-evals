// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K1: typed decision/spec dependency graph and
// transitive stale_premise / undermined propagation (zero Core-10 passive tokens).
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { writeTextAtomic } from "./file-lock.ts";

export type ArtifactKind = "adr" | "spec" | "decision";

export interface DependencyNode {
  id: string;
  kind: ArtifactKind;
  path: string;
  status: string;
  supersedes: string[];
  derivesFrom: string[];
  refutes: string[];
}

export interface StalePremiseFinding {
  nodeId: string;
  path: string;
  reason: "stale_premise" | "undermined";
  rootInvalidatedId: string;
  invalidatedById: string;
  chain: string[];
}

export interface StalePremiseReport {
  nodes: DependencyNode[];
  stale: StalePremiseFinding[];
  cleanIds: string[];
  cycles: string[][];
}

function parseListField(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]" || trimmed === "none") return [];
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

/**
 * Parse lightweight key: value metadata from a Markdown frontmatter block (--- ... ---)
 * or top-of-file metadata header lines (e.g. "id: ADR-01", "derives_from: [ADR-01]").
 */
export function parseArtifactMetadata(
  relPath: string,
  content: string,
): DependencyNode | null {
  const normalized = content.replace(/\r\n?/g, "\n");
  let headerLines: string[] = [];
  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      headerLines = normalized.slice(4, endIdx).split("\n");
    }
  } else {
    headerLines = normalized.split("\n").slice(0, 20);
  }

  const fields = new Map<string, string>();
  for (const line of headerLines) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (m) {
      fields.set(m[1]!.toLowerCase(), m[2]!.trim());
    }
  }

  const id = fields.get("id");
  if (!id) return null;

  const lowerPath = relPath.toLowerCase();
  const kind: ArtifactKind = lowerPath.includes("/adr/") || id.toUpperCase().startsWith("ADR-")
    ? "adr"
    : lowerPath.includes("/specs/") || id.toUpperCase().startsWith("SPEC-")
      ? "spec"
      : "decision";

  return {
    id,
    kind,
    path: relPath,
    status: (fields.get("status") ?? "active").toLowerCase(),
    supersedes: parseListField(fields.get("supersedes") ?? ""),
    derivesFrom: parseListField(fields.get("derives_from") ?? ""),
    refutes: parseListField(fields.get("refutes") ?? ""),
  };
}

function collectMarkdownFiles(dir: string, root: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      collectMarkdownFiles(full, root, out);
    } else if (st.isFile() && name.endsWith(".md")) {
      out.push(relative(root, full));
    }
  }
}

/**
 * Evaluate transitive staleness from any decision that supersedes or refutes an
 * upstream node across all derives_from edges. Handles cycles safely.
 */
export function propagateStalePremises(nodes: readonly DependencyNode[]): StalePremiseReport {
  const byId = new Map<string, DependencyNode>();
  for (const n of nodes) byId.set(n.id, n);

  // Reverse adjacency: upstreamId -> downstream dependent node ids
  const dependents = new Map<string, string[]>();
  const addDep = (upstream: string, downstream: string) => {
    const list = dependents.get(upstream) ?? [];
    if (!list.includes(downstream)) list.push(downstream);
    dependents.set(upstream, list);
  };

  // Track which nodes are invalidated (superseded or refuted) and by whom.
  const invalidators = new Map<string, { byId: string; reason: "stale_premise" | "undermined" }>();

  for (const node of nodes) {
    for (const dep of node.derivesFrom) {
      addDep(dep, node.id);
    }
    for (const sup of node.supersedes) {
      invalidators.set(sup, { byId: node.id, reason: "stale_premise" });
    }
    for (const ref of node.refutes) {
      invalidators.set(ref, { byId: node.id, reason: "undermined" });
    }
  }

  // Detect any cycles in derives_from edges using standard 3-color DFS.
  const color = new Map<string, 0 | 1 | 2>();
  const cycles: string[][] = [];
  const stack: string[] = [];

  const dfsCycle = (id: string) => {
    color.set(id, 1);
    stack.push(id);
    const node = byId.get(id);
    if (node) {
      for (const dep of node.derivesFrom) {
        if (!byId.has(dep)) continue;
        const c = color.get(dep) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(dep);
          cycles.push([...stack.slice(idx), dep]);
        } else if (c === 0) {
          dfsCycle(dep);
        }
      }
    }
    stack.pop();
    color.set(id, 2);
  };

  for (const node of nodes) {
    if ((color.get(node.id) ?? 0) === 0) dfsCycle(node.id);
  }

  // BFS from each invalidated root along derives_from reverse edges.
  const findingsByKey = new Map<string, StalePremiseFinding>();
  for (const [rootId, info] of invalidators.entries()) {
    const queue: Array<{ id: string; chain: string[] }> = [];
    const visited = new Set<string>([rootId]);
    for (const childId of dependents.get(rootId) ?? []) {
      queue.push({ id: childId, chain: [rootId, childId] });
      visited.add(childId);
    }

    while (queue.length > 0) {
      const current = queue.shift()!;
      const node = byId.get(current.id);
      if (!node) continue;
      // If this downstream node already supersedes the invalidated root or derives from the replacement
      // without deriving from the invalidated root, skip; here it explicitly derives from the chain.
      const key = `${node.id}::${rootId}::${info.byId}`;
      if (!findingsByKey.has(key)) {
        findingsByKey.set(key, {
          nodeId: node.id,
          path: node.path,
          reason: info.reason,
          rootInvalidatedId: rootId,
          invalidatedById: info.byId,
          chain: current.chain,
        });
      }
      for (const nextId of dependents.get(node.id) ?? []) {
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push({ id: nextId, chain: [...current.chain, nextId] });
        }
      }
    }
  }

  const stale = [...findingsByKey.values()].sort((a, b) =>
    a.nodeId.localeCompare(b.nodeId) || a.rootInvalidatedId.localeCompare(b.rootInvalidatedId),
  );
  const staleIds = new Set(stale.map((f) => f.nodeId));
  const cleanIds = nodes
    .map((n) => n.id)
    .filter((id) => !staleIds.has(id))
    .sort();

  return { nodes: [...nodes], stale, cleanIds, cycles };
}

/** Scan a repository's docs/ directory (and optional root md files) for stale premises. */
export const DEFAULT_STALE_PREMISE_AUDIT_PATH = ".gstack/stale-premise.json";

export function writeStalePremiseReport(
  repoDir: string,
  relPath: string = DEFAULT_STALE_PREMISE_AUDIT_PATH,
  scanSubdirs: readonly string[] = ["docs"],
): StalePremiseReport {
  const report = scanRepoStalePremises(repoDir, scanSubdirs);
  const full = join(repoDir, relPath);
  writeTextAtomic(full, JSON.stringify(report, null, 2) + "\n");
  return report;
}

export function scanRepoStalePremisesAtGitRef(
  repoDir: string,
  gitRef: string,
  scanSubdirs: readonly string[] = ["docs"],
): StalePremiseReport {
  const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const ls = spawnSync(gitBin, ["-C", repoDir, "ls-tree", "-r", "-z", "--name-only", gitRef, "--", ...scanSubdirs], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    env: gitEnv,
  });
  if (ls.error || ls.status !== 0) {
    throw new Error("Failed listing docs at git ref " + gitRef + ": " + (ls.error?.message || ls.stderr || "").trim());
  }
  const mdFiles = (ls.stdout ?? "")
    .split("\0")
    .filter((rel) => rel.endsWith(".md"))
    .sort();
  const nodes: DependencyNode[] = [];
  for (const rel of mdFiles) {
    const show = spawnSync(gitBin, ["-C", repoDir, "show", gitRef + ":" + rel], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      env: gitEnv,
    });
    if (show.error || show.status !== 0) {
      throw new Error("Failed reading " + rel + " at git ref " + gitRef);
    }
    const parsed = parseArtifactMetadata(rel, show.stdout ?? "");
    if (parsed) nodes.push(parsed);
  }
  return propagateStalePremises(nodes);
}

export function scanRepoStalePremises(repoDir: string, scanSubdirs: readonly string[] = ["docs"]): StalePremiseReport {
  const mdFiles: string[] = [];
  for (const sub of scanSubdirs) {
    collectMarkdownFiles(join(repoDir, sub), repoDir, mdFiles);
  }
  mdFiles.sort();

  const nodes: DependencyNode[] = [];
  for (const rel of mdFiles) {
    const content = readFileSync(join(repoDir, rel), "utf8");
    const parsed = parseArtifactMetadata(rel, content);
    if (parsed) nodes.push(parsed);
  }
  return propagateStalePremises(nodes);
}
