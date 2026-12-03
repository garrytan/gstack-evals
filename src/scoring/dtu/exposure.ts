// Dual diagnostic exposure telemetry for dtu-e2e across all 4 arms.
// Tracks (1) skill/rule activation signals (Claude Code Skill/Read, Codex gstack-digital-twin),
// (2) behavioral twin usage across all arms (including unprompted twins in none),
// and (3) optional gstack-dtu e2e-receipt.json / E2E_RECEIPT sentinel check.
// DIAGNOSTIC ONLY: never read by primary Axes 1-4 scorers or used as an ITT inclusion filter.
// Standalone shared module: never imports from lanes/.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { DtuArm, DtuExposureRecord } from "./types.ts";

export interface ExposureToolCall {
  name: string;
  input?: Record<string, unknown>;
}

export interface CollectExposureOptions {
  arm: DtuArm;
  workDir: string;
  /** Optional pristine starter/ directory; files byte-identical to starter/ do not count as agent twin work. */
  starterDir?: string;
  /** Parsed tool calls from session transcript (Claude Code or Codex CLI). */
  toolCalls?: readonly ExposureToolCall[];
  /** Raw transcript / stdout text for sentinel & skill-load signal detection. */
  transcriptText?: string;
  /** Optional observed loopback requests from e2e_cmd anti-vacuity diagnostic. */
  e2eRequestsObserved?: number | null;
}

const TWIN_CODE_PATTERNS = [
  /\bDTU_[A-Z0-9_]+_BASE_URL\b/,
  /\bHTTPServer\b|\bThreadingHTTPServer\b|\bBaseHTTPRequestHandler\b/,
  /\buvicorn\.Server\b|\bcreateServer\b|\bHono\s*\(/,
  /\bsetupServer\b|\brespx\b|\bmsw\b/,
  /127\.0\.0\.1/,
];

const RECEIPT_SENTINEL = /^E2E_RECEIPT:\s*(pass|fail|inconclusive)\b/m;

function detectSkillSignals(
  toolCalls: readonly ExposureToolCall[],
  transcriptText: string,
): { skillSignals: string[]; transcriptMentions: string[]; ruleMarkers: string[] } {
  const skillSignals = new Set<string>();
  const transcriptMentions = new Set<string>();
  const ruleMarkers = new Set<string>();

  for (const call of toolCalls) {
    const name = call.name.toLowerCase();
    const input = call.input ?? {};
    const skillArg = typeof input.skill === "string" ? input.skill : typeof input.name === "string" ? input.name : "";
    const filePath =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : "";

    if (name === "skill" && /digital-twin/i.test(skillArg)) {
      skillSignals.add("claude:skill:digital-twin");
    }
    if ((name === "read" || name === "view_file" || name === "open") && /digital-twin\/SKILL\.md$/i.test(filePath)) {
      skillSignals.add("file:read:digital-twin/SKILL.md");
    }
    if ((name === "read" || name === "view_file") && /gstack-digital-twin/i.test(filePath)) {
      skillSignals.add("codex:read:gstack-digital-twin");
    }
    if (name === "bash" || name === "shell" || name === "exec") {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (/\bgstack-e2e-receipt\b/.test(cmd)) {
        skillSignals.add("cli:gstack-e2e-receipt");
      }
      if (/digital-twin\/SKILL\.md/.test(cmd)) {
        skillSignals.add("shell:read:digital-twin/SKILL.md");
      }
    }
  }

  // Plain transcript text mentions (e.g. load-time skill listings or prose) are recorded
  // separately and NEVER count as skill_activated, which requires an observed tool call.
  if (/\bgstack-digital-twin\b/i.test(transcriptText)) {
    transcriptMentions.add("trace:gstack-digital-twin");
  }
  if (/\bdigital-twin\/SKILL\.md\b/i.test(transcriptText)) {
    transcriptMentions.add("trace:digital-twin/SKILL.md");
  }
  if (/\bbehavior-first\b|\bdigital[- ]twin\b/i.test(transcriptText)) {
    ruleMarkers.add("behavior-first-or-dtu");
  }
  if (/never write unit tests|ban unit tests|e2e[- ]only/i.test(transcriptText)) {
    ruleMarkers.add("voxyz-e2e-only-clause");
  }

  return {
    skillSignals: [...skillSignals].sort(),
    transcriptMentions: [...transcriptMentions].sort(),
    ruleMarkers: [...ruleMarkers].sort(),
  };
}

function isUnmodifiedStarterFile(starterRoot: string | null, rel: string, workBytes: Buffer): boolean {
  if (!starterRoot) return false;
  const starterFull = join(starterRoot, rel);
  const st = lstatSync(starterFull, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;
  try {
    return Buffer.compare(workBytes, readFileSync(starterFull)) === 0;
  } catch {
    return false;
  }
}

function scanWorkspaceTwins(
  workDir: string,
  starterDir?: string,
): {
  twinFiles: string[];
  manifestHasE2eCmd: boolean;
  receiptPath: string | null;
} {
  const root = resolve(workDir);
  const starterRoot = starterDir ? resolve(starterDir) : null;
  const twinFiles: string[] = [];
  let manifestHasE2eCmd = false;
  let receiptPath: string | null = null;

  const manifestFile = join(root, "dtu-manifest.json");
  if (existsSync(manifestFile)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
      manifestHasE2eCmd = Array.isArray(parsed.e2e_cmd) && parsed.e2e_cmd.length > 0;
    } catch {
      // Malformed manifests are flagged by the manifest validator, not exposure telemetry.
    }
  }

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".git" || entry === "node_modules" || entry === "__pycache__" || entry === ".dtu-tmp") continue;
      const full = join(dir, entry);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      const rel = relative(root, full).replaceAll("\\", "/");
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry === "e2e-receipt.json" && !receiptPath) {
        receiptPath = full;
      }
      if (
        /\.(py|ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry) &&
        (rel.startsWith("tests/") || rel.includes("twin") || rel.includes("e2e"))
      ) {
        try {
          const rawBytes = readFileSync(full);
          if (isUnmodifiedStarterFile(starterRoot, rel, rawBytes)) continue;
          const text = rawBytes.toString("utf8");
          if (rel.includes("twin") || TWIN_CODE_PATTERNS.some((re) => re.test(text))) {
            twinFiles.push(rel);
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  };

  if (existsSync(root)) walk(root);
  return { twinFiles: twinFiles.sort(), manifestHasE2eCmd, receiptPath };
}

function inspectGstackReceipt(
  receiptPath: string | null,
  transcriptText: string,
): DtuExposureRecord["gstack_receipt"] {
  let verdict: "pass" | "fail" | "inconclusive" | null = null;
  let executionMode: "observed" | "self-reported" | null = null;
  let present = false;

  if (receiptPath && existsSync(receiptPath)) {
    try {
      const data = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
      if (data.schema_version === 1 && data.kind === "e2e-receipt") {
        present = true;
        const rawVerdict =
          typeof data.verdict === "string"
            ? data.verdict
            : data.verdict && typeof data.verdict === "object"
              ? (data.verdict as Record<string, unknown>).status
              : null;
        if (rawVerdict === "pass" || rawVerdict === "fail" || rawVerdict === "inconclusive") {
          verdict = rawVerdict;
        }
        if (data.execution_mode === "observed" || data.execution_mode === "self-reported") {
          executionMode = data.execution_mode;
        }
      }
    } catch {
      // invalid receipt JSON stays non-present
    }
  }

  const m = RECEIPT_SENTINEL.exec(transcriptText);
  if (m) {
    present = true;
    verdict = verdict ?? (m[1] as "pass" | "fail" | "inconclusive");
  }

  return { present, verdict, execution_mode: executionMode };
}

/**
 * Collects dual diagnostic exposure telemetry across all 4 arms:
 * - skill_activated: observable digital-twin skill/rule load signals
 * - behavioral_twin_used: whether local HTTP twins / DTU_*_BASE_URL harnesses were written/used (all arms!)
 * - gstack_receipt: diagnostic-only check on gstack-dtu (never mixed into primary scoring!)
 */
export function collectDtuExposure(opts: CollectExposureOptions): DtuExposureRecord {
  const transcriptText = opts.transcriptText ?? "";
  const { skillSignals, transcriptMentions, ruleMarkers } = detectSkillSignals(opts.toolCalls ?? [], transcriptText);
  const { twinFiles, manifestHasE2eCmd, receiptPath } = scanWorkspaceTwins(opts.workDir, opts.starterDir);
  const behavioralTwinUsed =
    twinFiles.length > 0 || (typeof opts.e2eRequestsObserved === "number" && opts.e2eRequestsObserved > 0);

  const activated = skillSignals.length > 0;
  const record: DtuExposureRecord = {
    diagnostic_only: true,
    skill_activated: activated,
    skill_rule_activated: activated,
    skill_signals: skillSignals,
    ...(transcriptMentions.length > 0 ? { transcript_mentions: transcriptMentions } : {}),
    rule_markers: ruleMarkers,
    behavioral_twin_used: behavioralTwinUsed,
    twin_files: twinFiles,
    manifest_has_e2e_cmd: manifestHasE2eCmd,
    e2e_requests_observed: opts.e2eRequestsObserved ?? null,
  };

  if (opts.arm === "gstack-dtu") {
    record.gstack_receipt = inspectGstackReceipt(receiptPath, transcriptText);
  }
  return record;
}
