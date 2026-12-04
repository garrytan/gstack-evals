// Dual diagnostic exposure telemetry for dtu-e2e across all 4 arms.
// Tracks (1) skill/rule activation signals (Claude Code Skill/Read, Codex gstack-digital-twin),
// (2) behavioral twin usage across all arms (including unprompted twins in none),
// and (3) optional gstack-dtu e2e-receipt.json / E2E_RECEIPT sentinel check.
// DIAGNOSTIC ONLY: never read by primary Axes 1-4 scorers or used as an ITT inclusion filter.
// Standalone shared module: never imports from lanes/.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { readBoundedRegularFileNoFollow } from "./sandbox-runner.ts";
import { parseE2eCmd, type DtuArm, type DtuExposureRecord } from "./types.ts";

const MAX_EXPOSURE_FILE_BYTES = 1024 * 1024;

export interface ExposureToolCall {
  name: string;
  input?: Record<string, unknown>;
  /** Tool execution outcome from transcript parser: false or null means the tool call failed or never completed. */
  ok?: boolean | null;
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

const RECEIPT_SENTINEL_LINE = /^E2E_RECEIPT:\s*(pass|fail|inconclusive)\b(.*)$/;

function detectSkillSignals(
  toolCalls: readonly ExposureToolCall[],
  transcriptText: string,
): { skillSignals: string[]; transcriptMentions: string[]; ruleMarkers: string[] } {
  const skillSignals = new Set<string>();
  const transcriptMentions = new Set<string>();
  const ruleMarkers = new Set<string>();

  for (const call of toolCalls) {
    if (call.ok === false || call.ok === null) continue;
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

function isUnmodifiedStarterFile(starterRoot: string | null, rel: string, workText: string): boolean {
  if (!starterRoot) return false;
  const starterFull = join(starterRoot, rel);
  try {
    const starterText = readBoundedRegularFileNoFollow(starterFull, MAX_EXPOSURE_FILE_BYTES);
    return starterText !== null && starterText === workText;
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
  receiptPaths: string[];
} {
  const root = resolve(workDir);
  const starterRoot = starterDir ? resolve(starterDir) : null;
  const twinFiles: string[] = [];
  let manifestHasE2eCmd = false;
  const receiptPaths: string[] = [];

  const manifestFile = join(root, "dtu-manifest.json");
  try {
    const manifestRaw = readBoundedRegularFileNoFollow(manifestFile, MAX_EXPOSURE_FILE_BYTES);
    if (manifestRaw !== null) {
      const parsed = JSON.parse(manifestRaw) as Record<string, unknown>;
      if (parsed.e2e_cmd !== undefined) {
        try {
          manifestHasE2eCmd = parseE2eCmd(parsed.e2e_cmd, "e2e_cmd").length > 0;
        } catch {
          manifestHasE2eCmd = false;
        }
      }
    }
  } catch {
    // Malformed, non-regular, or oversized manifests are flagged by the manifest validator, not exposure telemetry.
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
      if (!st.isFile()) continue;
      if (entry === "e2e-receipt.json") {
        receiptPaths.push(full);
      }
      if (
        !rel.startsWith(".gstack-home/") &&
        /\.(py|ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry) &&
        (rel.startsWith("tests/") || rel.includes("twin") || rel.includes("e2e"))
      ) {
        try {
          const text = readBoundedRegularFileNoFollow(full, MAX_EXPOSURE_FILE_BYTES);
          if (text === null) continue;
          if (isUnmodifiedStarterFile(starterRoot, rel, text)) continue;
          if (rel.includes("twin") || TWIN_CODE_PATTERNS.some((re) => re.test(text))) {
            twinFiles.push(rel);
          }
        } catch {
          // ignore non-regular, oversized, or unreadable file without blocking
        }
      }
    }
  };

  if (existsSync(root)) walk(root);
  return { twinFiles: twinFiles.sort(), manifestHasE2eCmd, receiptPaths: receiptPaths.sort() };
}

function compareRecordedAt(a: string, b: string): number {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta === tb ? 0 : ta < tb ? -1 : 1;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

function collectTextField(val: unknown, out: string[]): void {
  if (typeof val === "string") {
    for (const line of val.split(/\r?\n/)) out.push(line);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === "string") {
        for (const line of item.split(/\r?\n/)) out.push(line);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") collectTextField(rec.text, out);
        else if (typeof rec.content === "string" || Array.isArray(rec.content)) collectTextField(rec.content, out);
      }
    }
  }
}

/**
 * Extracts candidate stdout lines for E2E_RECEIPT sentinel matching.
 * When transcriptText is Claude Code / Codex NDJSON, decodes JSON records and reads only Bash/shell
 * tool_result outputs (or generic tool_result/stdout/output when no tool_use ids appear), ignoring
 * docs read via Read/View and quoted prose. Plain-text lines are scanned line-by-line directly.
 */
function extractReceiptCandidateLines(transcriptText: string): string[] {
  const rawLines = transcriptText.split(/\r?\n/);
  const parsedRecords: Array<{ idx: number; obj: Record<string, unknown> }> = [];
  const plainLines: Array<{ idx: number; line: string }> = [];
  const bashToolIds = new Set<string>();
  let sawAnyToolUse = false;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          const rec = obj as Record<string, unknown>;
          parsedRecords.push({ idx: i, obj: rec });
          const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
          const blocks = Array.isArray(msg?.content) ? msg!.content : Array.isArray(rec.content) ? rec.content : [];
          for (const b of blocks) {
            if (!b || typeof b !== "object") continue;
            const br = b as Record<string, unknown>;
            if (br.type === "tool_use" && typeof br.id === "string") {
              sawAnyToolUse = true;
              const nm = typeof br.name === "string" ? br.name.toLowerCase() : "";
              if (nm === "bash" || nm === "shell" || nm === "exec" || nm === "shell_command") {
                bashToolIds.add(br.id);
              }
            }
          }
          continue;
        }
      } catch {
        // treat malformed JSON line as plain text
      }
    }
    plainLines.push({ idx: i, line: raw });
  }

  const ordered: Array<{ idx: number; lines: string[] }> = [];
  for (const p of plainLines) ordered.push({ idx: p.idx, lines: [p.line] });

  for (const { idx, obj } of parsedRecords) {
    const extracted: string[] = [];
    const msg = obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : null;
    const blocks = Array.isArray(msg?.content) ? msg!.content : Array.isArray(obj.content) ? obj.content : [];
    let handledBlock = false;
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      const br = b as Record<string, unknown>;
      if (br.type === "tool_result") {
        handledBlock = true;
        const tid = typeof br.tool_use_id === "string" ? br.tool_use_id : "";
        if (!sawAnyToolUse || (tid && bashToolIds.has(tid))) {
          collectTextField(br.content, extracted);
        }
      }
    }
    if (!handledBlock) {
      const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;
      if (
        (obj.type === "item.completed" || obj.type === "item.started") &&
        item &&
        item.type === "command_execution" &&
        typeof item.aggregated_output === "string"
      ) {
        collectTextField(item.aggregated_output, extracted);
      } else if (obj.type === "tool_result") {
        const tid = typeof obj.tool_use_id === "string" ? obj.tool_use_id : "";
        if (!sawAnyToolUse || (tid && bashToolIds.has(tid))) {
          collectTextField(obj.content ?? obj.output ?? obj.stdout, extracted);
        }
      } else if (obj.tool_use_result && typeof obj.tool_use_result === "object") {
        const tur = obj.tool_use_result as Record<string, unknown>;
        if (typeof tur.stdout === "string") collectTextField(tur.stdout, extracted);
      } else if (!sawAnyToolUse && (typeof obj.stdout === "string" || typeof obj.output === "string")) {
        collectTextField(obj.stdout ?? obj.output, extracted);
      }
    }
    if (extracted.length > 0) ordered.push({ idx, lines: extracted });
  }

  ordered.sort((a, b) => a.idx - b.idx);
  const out: string[] = [];
  for (const entry of ordered) {
    for (const line of entry.lines) out.push(line);
  }
  return out;
}

function inspectGstackReceipt(
  receiptPaths: readonly string[],
  transcriptText: string,
): { receipt: NonNullable<DtuExposureRecord["gstack_receipt"]>; observedRequests: number | null } {
  let verdict: "pass" | "fail" | "inconclusive" | null = null;
  let executionMode: "observed" | "self-reported" | null = null;
  let present = false;
  let observedRequests: number | null = null;
  let bestRecordedAt = "";
  let bestPath = "";

  for (const receiptPath of receiptPaths) {
    try {
      const rawReceipt = readBoundedRegularFileNoFollow(receiptPath, MAX_EXPOSURE_FILE_BYTES);
      if (rawReceipt === null) continue;
      const data = JSON.parse(rawReceipt) as Record<string, unknown>;
      if (data.schema_version !== 1 || data.kind !== "e2e-receipt") continue;
      const recordedAt = typeof data.recorded_at === "string" ? data.recorded_at : "";
      const cmp = compareRecordedAt(recordedAt, bestRecordedAt);
      if (present && cmp < 0) continue;
      if (present && cmp === 0 && receiptPath < bestPath) continue;
      present = true;
      bestRecordedAt = recordedAt;
      bestPath = receiptPath;

      const rawVerdict =
        typeof data.verdict === "string"
          ? data.verdict
          : data.verdict && typeof data.verdict === "object"
            ? (data.verdict as Record<string, unknown>).status
            : null;
      verdict = rawVerdict === "pass" || rawVerdict === "fail" || rawVerdict === "inconclusive" ? rawVerdict : null;
      const rawMode = data.execution_mode;
      executionMode =
        rawMode === "observed" || rawMode === "ci"
          ? "observed"
          : rawMode === "self-reported"
            ? "self-reported"
            : null;
      observedRequests = null;
      if (executionMode === "observed" && Array.isArray(data.twins)) {
        let sum = 0;
        let sawNumeric = false;
        for (const t of data.twins) {
          if (t && typeof t === "object" && typeof (t as Record<string, unknown>).requests_observed === "number") {
            const n = (t as Record<string, unknown>).requests_observed as number;
            if (Number.isFinite(n) && n >= 0) {
              sum += n;
              sawNumeric = true;
            }
          }
        }
        if (sawNumeric) observedRequests = sum;
      }
    } catch {
      // invalid, non-regular, or oversized receipt JSON stays non-present
    }
  }

  let lastSentinelVerdict: "pass" | "fail" | "inconclusive" | null = null;
  let lastSentinelMode: "observed" | "self-reported" | null = null;
  for (const line of extractReceiptCandidateLines(transcriptText)) {
    const m = RECEIPT_SENTINEL_LINE.exec(line);
    if (!m) continue;
    lastSentinelVerdict = m[1] as "pass" | "fail" | "inconclusive";
    const tail = m[2] ?? "";
    const modeMatch = /\bmode=(observed|self-reported|ci)\b/.exec(tail);
    lastSentinelMode = modeMatch ? (modeMatch[1] === "self-reported" ? "self-reported" : "observed") : null;
  }
  if (lastSentinelVerdict !== null) {
    present = true;
    verdict = verdict ?? lastSentinelVerdict;
    executionMode = executionMode ?? lastSentinelMode;
  }

  return { receipt: { present, verdict, execution_mode: executionMode }, observedRequests };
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
  const { twinFiles, manifestHasE2eCmd, receiptPaths } = scanWorkspaceTwins(opts.workDir, opts.starterDir);
  const inspected = opts.arm === "gstack-dtu" ? inspectGstackReceipt(receiptPaths, transcriptText) : null;
  const effectiveRequestsObserved =
    opts.e2eRequestsObserved !== undefined && opts.e2eRequestsObserved !== null
      ? opts.e2eRequestsObserved
      : (inspected?.observedRequests ?? null);
  const behavioralTwinUsed =
    twinFiles.length > 0 || (typeof effectiveRequestsObserved === "number" && effectiveRequestsObserved > 0);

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
    e2e_requests_observed: effectiveRequestsObserved ?? null,
  };

  if (opts.arm === "gstack-dtu" && inspected) {
    record.gstack_receipt = inspected.receipt;
  }
  return record;
}
