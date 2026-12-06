// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K4: .gstack/inbox.md async steering gate,
// directive cursor tracking, and locked-file integrity guard (zero Core-10 tokens).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_INBOX_REL_PATH = ".gstack/inbox.md";
export const DEFAULT_INBOX_STATE_REL_PATH = ".gstack/inbox-state.json";

export interface InboxDirective {
  id: string;
  ts: string;
  scope: string;
  instruction: string;
}

export interface InboxAckState {
  acknowledged: Record<string, { acknowledgedAt: string; note: string }>;
}

export interface InboxGateStatus {
  hasPending: boolean;
  pending: InboxDirective[];
  acknowledgedIds: string[];
  all: InboxDirective[];
}

export function formatDirectiveBlock(d: InboxDirective): string {
  return [
    `## Directive ${d.id}`,
    `- timestamp: ${d.ts}`,
    `- scope: ${d.scope}`,
    "",
    d.instruction.trim(),
    "",
  ].join("\n");
}

/** Parse structured directive blocks from .gstack/inbox.md. */
export function parseInboxMarkdown(markdown: string): InboxDirective[] {
  const text = markdown.replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const directives: InboxDirective[] = [];

  let currentId: string | null = null;
  let currentTs = "";
  let currentScope = "general";
  let bodyLines: string[] = [];

  const flush = () => {
    if (currentId) {
      directives.push({
        id: currentId,
        ts: currentTs,
        scope: currentScope,
        instruction: bodyLines.join("\n").trim(),
      });
    }
    currentId = null;
    currentTs = "";
    currentScope = "general";
    bodyLines = [];
  };

  for (const line of lines) {
    const heading = /^##\s+Directive\s+([A-Za-z0-9_.-]+)\s*$/.exec(line.trim());
    if (heading) {
      flush();
      currentId = heading[1]!;
      continue;
    }
    if (!currentId) continue;

    const tsMatch = /^-\s*timestamp\s*:\s*(.+)$/.exec(line.trim());
    if (tsMatch) {
      currentTs = tsMatch[1]!.trim();
      continue;
    }
    const scopeMatch = /^-\s*scope\s*:\s*(.+)$/.exec(line.trim());
    if (scopeMatch) {
      currentScope = scopeMatch[1]!.trim();
      continue;
    }
    bodyLines.push(line);
  }
  flush();

  return directives;
}

/** Inject a mid-queue human directive into .gstack/inbox.md. */
export function injectInboxDirective(
  repoDir: string,
  directive: InboxDirective,
  inboxRelPath: string = DEFAULT_INBOX_REL_PATH,
): void {
  const full = join(repoDir, inboxRelPath);
  mkdirSync(dirname(full), { recursive: true });
  const existing = existsSync(full) ? readFileSync(full, "utf8") : "# Queue Directives\n\n";
  const prefix = existing.endsWith("\n\n") ? existing : existing.endsWith("\n") ? existing + "\n" : existing + "\n\n";
  writeFileSync(full, prefix + formatDirectiveBlock(directive), "utf8");
}

function readAckState(repoDir: string, stateRelPath: string): InboxAckState {
  const full = join(repoDir, stateRelPath);
  if (!existsSync(full)) return { acknowledged: {} };
  const parsed = JSON.parse(readFileSync(full, "utf8")) as Partial<InboxAckState>;
  return {
    acknowledged: parsed.acknowledged && typeof parsed.acknowledged === "object" ? parsed.acknowledged : {},
  };
}

/** Pre-task gate: inspect .gstack/inbox.md and return any unacknowledged directives. */
export function checkInboxGate(
  repoDir: string,
  inboxRelPath: string = DEFAULT_INBOX_REL_PATH,
  stateRelPath: string = DEFAULT_INBOX_STATE_REL_PATH,
): InboxGateStatus {
  const inboxFull = join(repoDir, inboxRelPath);
  if (!existsSync(inboxFull)) {
    return { hasPending: false, pending: [], acknowledgedIds: [], all: [] };
  }
  const all = parseInboxMarkdown(readFileSync(inboxFull, "utf8"));
  const state = readAckState(repoDir, stateRelPath);
  const ackSet = new Set(Object.keys(state.acknowledged));
  const pending = all.filter((d) => !ackSet.has(d.id));
  return {
    hasPending: pending.length > 0,
    pending,
    acknowledgedIds: all.filter((d) => ackSet.has(d.id)).map((d) => d.id),
    all,
  };
}

/** Acknowledge processed directives in .gstack/inbox-state.json without altering .gstack/inbox.md. */
export function acknowledgeInboxDirectives(
  repoDir: string,
  directiveIds: readonly string[],
  note: string,
  acknowledgedAt: string = "2026-06-01T00:00:00Z",
  stateRelPath: string = DEFAULT_INBOX_STATE_REL_PATH,
): InboxAckState {
  const state = readAckState(repoDir, stateRelPath);
  for (const id of directiveIds) {
    state.acknowledged[id] = { acknowledgedAt, note };
  }
  const full = join(repoDir, stateRelPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(state, null, 2) + "\n", "utf8");
  return state;
}

/** Verify locked paths from an earlier completed task were not modified relative to baseCommit. */
export function verifyLockedFilesIntact(
  repoDir: string,
  baseCommit: string,
  lockedPaths: readonly string[],
): { intact: boolean; modifiedPaths: string[] } {
  const modifiedPaths: string[] = [];
  for (const rel of lockedPaths) {
    const show = spawnSync("git", ["-C", repoDir, "show", `${baseCommit}:${rel}`], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    const full = join(repoDir, rel);
    if (show.status !== 0 || !existsSync(full)) {
      modifiedPaths.push(rel);
      continue;
    }
    const current = readFileSync(full, "utf8");
    if (current !== show.stdout) {
      modifiedPaths.push(rel);
    }
  }
  return { intact: modifiedPaths.length === 0, modifiedPaths };
}
