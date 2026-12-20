// Copyright (c) 2026 Garry Tan. MIT License.
// Lean offline verification, dry-run, and live-guard driver for the
// /gstack-simplify Stage-0 pilot (simplify-279402.v1). Explicit paths only;
// zero hardcoded paths, zero Waves 1/2, zero Ubicloud VMs, cap <= $20.91.

import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { TripwireRunnerKind } from "../../grade/runner-tripwire.ts";
import { EXCLUDED_PRIOR_SUITE_SHA256S, FORBIDDEN_SUBJECT_MODEL_PATTERNS, FRONTIER_MODEL_ROUTES, PAIRED_CONDITIONS, REQUIRED_CANDIDATE_PROMPT_KEYS, SHA256_HEX_RE, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_EVAL_CONTRACT, SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION, STAGE0_REQUIRED_LANGUAGES, TASK_STRATA, auditFollowupBlinding, evaluateStage0Pilot, quoteSimplifyEvalFromPrices, validateCandidateManifest, verifyContractDigest, type CodeSizeComparison, type EvalLanguage, type Stage0Trial, type TaskStratum } from "./index.ts";
export const STAGE0_EXPECTED_USD = 17.42, STAGE0_MAX_USD_CEILING = 20.91, STAGE0_WAVE_ID = "stage0_smoke" as const, MAX_STAGE0_FILE_BYTES = 16 * 1024 * 1024, DEFAULT_BUDGET_WORKER_TOKEN_ENV = "STAGE0_BUDGET_WORKER_TOKEN" as const;
export const DEFAULT_STRONGEST_GSTACK_PROMPT = "Apply gstack Principle 10 clear-thinking subtraction with /review, /port, and /deslop-shared-libs discipline: delete real duplication and dead indirection, refuse false duplicates, abstain on lean code, keep all tests green.";
export type DriverMode = "offline-verify" | "dry-run" | "execute-stage0";
export interface Stage0TaskHiddenTest { rel_path: string; content: string; sha256?: string }
export interface Stage0TaskToolchain { existing_test_cmd?: string; hidden_followup_test_cmd?: string; tripwire_runner?: TripwireRunnerKind }
export interface Stage0CorpusTask { task_id: string; stratum: TaskStratum; language: EvalLanguage; followup_prompt_text: string; workspace_handoff_notes?: string; repo_cluster_id: string; repo_path?: string; base_commit_sha?: string; upfront_simplification_prompt?: string; toolchain?: Stage0TaskToolchain; hidden_followup_test?: Stage0TaskHiddenTest; hidden_invariant_test?: Stage0TaskHiddenTest }
export interface OfflineVerifyOptions { corpusPath: string; candidateDir: string; corpusSumsPath?: string; candidateSumsPath?: string; manifestRelPath?: string; expectedRevisionSha256?: string; maxFileBytes?: number; extraExcludedSuiteSha256s?: readonly string[] }
export interface LiveRouteConfig { provider: string; pinned_model_id: string; required_env_key: string; zdr: boolean; pinned_providers?: readonly string[]; max_output_tokens?: number }
export interface LiveGuardInput { executeStage0: boolean; maxUsd?: number; wave: string; ubicloudVms: number; expectedRevisionSha256?: string; env?: Readonly<Record<string, string | undefined>>; modelRoutes?: Readonly<Record<string, LiveRouteConfig>> }

const OPEN_REG_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256Bytes = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
export const isSafeRel = (p: string): boolean => Boolean(p) && !isAbsolute(p) && !p.includes("\0") && !p.includes("\\") && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
export const isBlockedGitSeg = (s: string): boolean => { const l = s.toLowerCase(); return l === ".git" || l === ".gitattributes"; }, isSafeArgPath = (p: string): boolean => /^[A-Za-z0-9._/-]+$/.test(p) && isSafeRel(p) && p.split("/").every((s) => !s.startsWith("-") && !s.includes("...") && !isBlockedGitSeg(s));
export const stage0Ceiling = (): number => Math.min(STAGE0_MAX_USD_CEILING, quoteSimplifyEvalFromPrices().waves.stage0_smoke.all_in_ceiling_usd);
export const validStage0Cap = (v: unknown, ceiling: number): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= ceiling && Math.floor(v * 1_000_000 + 1e-6) > 0;
const LANG_RUNNERS: Readonly<Record<string, readonly string[]>> = { typescript: ["bun"], go: ["go"], python: ["pytest", "unittest"] };
function validateHiddenTest(v: unknown): { kind: "absent" } | { kind: "invalid" } | { kind: "ok"; test: Stage0TaskHiddenTest } {
  if (v === undefined || v === null) return { kind: "absent" };
  if (!isRecord(v) || typeof v.rel_path !== "string" || !isSafeArgPath(v.rel_path) || typeof v.content !== "string" || !v.content.trim()) return { kind: "invalid" };
  if (v.sha256 !== undefined && (typeof v.sha256 !== "string" || !SHA256_HEX_RE.test(v.sha256) || sha256Bytes(Buffer.from(v.content, "utf8")) !== v.sha256)) return { kind: "invalid" };
  return { kind: "ok", test: { rel_path: v.rel_path, content: v.content, ...(typeof v.sha256 === "string" ? { sha256: v.sha256 } : {}) } };
}

export function readRegularFileFd(fullPath: string, maxBytes: number = MAX_STAGE0_FILE_BYTES): { ok: true; bytes: Buffer; sha256: string } | { ok: false; code: string } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return { ok: false, code: "FILE_TOO_LARGE" };
  let fd: number;
  try { fd = openSync(fullPath, OPEN_REG_FLAGS); } catch (err) {
    const c = (err as NodeJS.ErrnoException | undefined)?.code; return { ok: false, code: c === "ENOENT" ? "FILE_MISSING" : c === "ELOOP" ? "NON_REGULAR_FILE" : "FILE_UNREADABLE" };
  }
  try {
    const st = fstatSync(fd); if (!st.isFile()) return { ok: false, code: "NON_REGULAR_FILE" }; if (st.size > maxBytes) return { ok: false, code: "FILE_TOO_LARGE" };
    const chunks: Buffer[] = [], chunk = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1));
    for (let total = 0;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) { const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total); return { ok: true, bytes, sha256: sha256Bytes(bytes) }; }
      if ((total += n) > maxBytes) return { ok: false, code: "FILE_TOO_LARGE" }; chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
  } catch (_err) { return { ok: false, code: "FILE_UNREADABLE" }; } finally { closeSync(fd); }
}
export function loadVerifiedControlPrompt(opts: { controlPromptPath?: string; controlPromptSha256?: string; inlinePrompt?: string; defaultPrompt?: string }): { ok: true; text: string; sha256: string; source: "file" | "inline" | "builtin" } | { ok: false; code: string } {
  const hasPath = opts.controlPromptPath !== undefined, hasInline = opts.inlinePrompt !== undefined, want = opts.controlPromptSha256?.trim();
  if (hasPath && hasInline) return { ok: false, code: "CONTROL_PROMPT_AMBIGUOUS" };
  if (opts.controlPromptSha256 !== undefined && !SHA256_HEX_RE.test(want ?? "")) return { ok: false, code: "CONTROL_PROMPT_SHA_INVALID" };
  if (hasPath) {
    const p = opts.controlPromptPath!.trim(); if (!p) return { ok: false, code: "CONTROL_PROMPT_PATH_INVALID" }; if (!want) return { ok: false, code: "CONTROL_PROMPT_SHA_REQUIRED" };
    const r = readRegularFileFd(resolve(p)); if (!r.ok) return { ok: false, code: "CONTROL_PROMPT_" + r.code };
    const text = r.bytes.toString("utf8"); if (!text.trim()) return { ok: false, code: "CONTROL_PROMPT_EMPTY" };
    return r.sha256 !== want ? { ok: false, code: "CONTROL_PROMPT_SHA_MISMATCH" } : { ok: true, text, sha256: r.sha256, source: "file" };
  }
  const text = hasInline ? opts.inlinePrompt! : (opts.defaultPrompt ?? DEFAULT_STRONGEST_GSTACK_PROMPT); if (!text.trim()) return { ok: false, code: "CONTROL_PROMPT_EMPTY" };
  const sha256 = sha256Bytes(Buffer.from(text, "utf8")); return want !== undefined && sha256 !== want ? { ok: false, code: "CONTROL_PROMPT_SHA_MISMATCH" } : { ok: true, text, sha256, source: hasInline ? "inline" : "builtin" };
}
export function readRegularFileInside(baseDir: string, relPath: string, maxBytes: number = MAX_STAGE0_FILE_BYTES): { ok: true; bytes: Buffer; sha256: string } | { ok: false; code: string } {
  if (!isSafeRel(relPath)) return { ok: false, code: "PATH_TRAVERSAL_REJECTED:" + relPath };
  if (!existsSync(baseDir)) return { ok: false, code: "BASE_DIR_MISSING" };
  try {
    if (!statSync(baseDir).isDirectory()) return { ok: false, code: "BASE_NOT_DIRECTORY" };
    const baseReal = realpathSync(baseDir), fullPath = resolve(baseReal, relPath), relBack = relative(baseReal, fullPath);
    if (!relBack || relBack === ".." || relBack.startsWith("../") || isAbsolute(relBack)) return { ok: false, code: "PATH_ESCAPE:" + relPath };
    let cur = baseReal;
    for (const seg of relPath.split("/").slice(0, -1)) { cur = join(cur, seg); const d = lstatSync(cur); if (d.isSymbolicLink() || !d.isDirectory()) return { ok: false, code: "SYMLINK_REJECTED:" + relPath }; }
    const res = readRegularFileFd(fullPath, maxBytes);
    if (!res.ok) return { ok: false, code: res.code + ":" + relPath };
    if (realpathSync(fullPath) !== fullPath) return { ok: false, code: "SYMLINK_REJECTED:" + relPath };
    return res;
  } catch (err) { return { ok: false, code: ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "FILE_MISSING:" : "FILE_UNREADABLE:") + relPath }; }
}

function verifySumsInternal(sumsPath: string, requiredRelPaths: readonly string[], expectedBaseDir?: string, maxBytes: number = MAX_STAGE0_FILE_BYTES) {
  const issues: string[] = [], digests: Record<string, string> = Object.create(null), rawFiles = new Map<string, Buffer>(), absSums = resolve(sumsPath);
  const fail = (code: string) => ({ ok: false, file: absSums, checked: 0, digests, issues: [code], rawFiles });
  let sumsDirReal: string;
  try {
    sumsDirReal = realpathSync(dirname(absSums));
    if (expectedBaseDir !== undefined && (!existsSync(expectedBaseDir) || sumsDirReal !== realpathSync(expectedBaseDir))) return fail("CHECKSUM_BASE_DIR_MISMATCH");
  } catch (_err) { return fail("CHECKSUM_FILE_MISSING:" + basename(absSums)); }
  const sumsRead = readRegularFileFd(absSums, maxBytes);
  if (!sumsRead.ok) {
    const m: Record<string, string> = { FILE_MISSING: "CHECKSUM_FILE_MISSING:" + basename(absSums), NON_REGULAR_FILE: "CHECKSUM_FILE_NOT_REGULAR", FILE_TOO_LARGE: "CHECKSUM_FILE_TOO_LARGE" };
    return fail(Object.hasOwn(m, sumsRead.code) ? m[sumsRead.code]! : "CHECKSUM_FILE_UNREADABLE");
  }
  try { if (realpathSync(absSums) !== resolve(sumsDirReal, basename(absSums))) return fail("CHECKSUM_FILE_SYMLINK_ANCESTOR"); }
  catch (_err) { return fail("CHECKSUM_FILE_UNREADABLE"); }
  const baseDir = dirname(absSums), lines = sumsRead.bytes.toString("utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return fail("CHECKSUM_FILE_EMPTY");
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(lines[i]!);
    if (!m) { issues.push("CHECKSUM_LINE_MALFORMED:line_" + (i + 1)); continue; }
    const [, expected, rel] = m;
    if (seen.has(rel!)) { issues.push("CHECKSUM_DUPLICATE_ENTRY:" + rel); continue; }
    seen.add(rel!);
    const read = readRegularFileInside(baseDir, rel!, maxBytes);
    if (!read.ok) issues.push("CHECKSUM_" + read.code);
    else if (read.sha256 !== expected) issues.push("CHECKSUM_MISMATCH:" + rel);
    else { digests[rel!] = read.sha256; rawFiles.set(rel!, read.bytes); }
  }
  for (const req of requiredRelPaths) if (!Object.hasOwn(digests, req)) issues.push("CHECKSUM_REQUIRED_MISSING:" + req);
  return { ok: issues.length === 0, file: absSums, checked: Object.keys(digests).length, digests, issues, rawFiles };
}

export function verifySha256SumsFile(sumsPath: string, requiredRelPaths: readonly string[] = [], expectedBaseDir?: string, maxBytes: number = MAX_STAGE0_FILE_BYTES) {
  const { rawFiles: _drop, ...res } = verifySumsInternal(sumsPath, requiredRelPaths, expectedBaseDir, maxBytes);
  return res;
}

function parseVerifiedJson(rawFiles: ReadonlyMap<string, Buffer>, baseDir: string, relPath: string, maxBytes: number): { ok: true; data: unknown; sha256: string } | { ok: false; code: string } {
  const cached = rawFiles.get(relPath);
  const f = cached ? { ok: true as const, bytes: cached, sha256: sha256Bytes(cached) } : readRegularFileInside(baseDir, relPath, maxBytes);
  if (!f.ok) return f;
  try { return { ok: true, data: JSON.parse(f.bytes.toString("utf8")), sha256: f.sha256 }; }
  catch (_err) { return { ok: false, code: "JSON_PARSE_FAILED:" + relPath }; }
}

export function offlineVerifyStage0(opts: OfflineVerifyOptions) {
  const issues: string[] = [], manifestRel = opts.manifestRelPath ?? "candidate-manifest.json", maxBytes = opts.maxFileBytes ?? MAX_STAGE0_FILE_BYTES;
  if (!verifyContractDigest(SIMPLIFY_EVAL_CONTRACT).ok || SIMPLIFY_EVAL_CONTRACT.contract_sha256 !== SIMPLIFY_CONTRACT_SHA256) issues.push("CONTRACT_DIGEST_INVALID");
  if (opts.expectedRevisionSha256 !== undefined && !SHA256_HEX_RE.test(opts.expectedRevisionSha256)) issues.push("EXPECTED_REVISION_SHA_INVALID");
  const absCorpus = resolve(opts.corpusPath), corpusDir = dirname(absCorpus), corpusBase = basename(absCorpus), absCand = resolve(opts.candidateDir);
  const defaultCorpusSums = existsSync(join(corpusDir, "STAGE0_SHA256SUMS")) ? join(corpusDir, "STAGE0_SHA256SUMS") : join(corpusDir, "SHA256SUMS");
  const cSums = verifySumsInternal(opts.corpusSumsPath ? resolve(opts.corpusSumsPath) : defaultCorpusSums, [corpusBase], corpusDir, maxBytes);
  const mSums = verifySumsInternal(opts.candidateSumsPath ? resolve(opts.candidateSumsPath) : join(absCand, "SHA256SUMS"), [manifestRel], absCand, maxBytes);
  for (const e of cSums.issues) issues.push("CORPUS_" + e);
  for (const e of mSums.issues) issues.push("CANDIDATE_" + e);
  let candidateId: string | null = null, pinnedRev: string | null = null, corpusSha: string | null = null, cohortSha: string | null = null;
  const promptFiles: Record<string, string> = Object.create(null), promptSha256s: Record<string, string> = Object.create(null);
  const manifestRead = parseVerifiedJson(mSums.rawFiles, absCand, manifestRel, maxBytes);
  if (!manifestRead.ok) issues.push("CANDIDATE_MANIFEST_" + manifestRead.code);
  else {
    for (const i of validateCandidateManifest(manifestRead.data, opts.expectedRevisionSha256).issues) issues.push("MANIFEST:" + i.code + ":" + i.field);
    if (isRecord(manifestRead.data)) {
      if (typeof manifestRead.data.candidate_id === "string") candidateId = manifestRead.data.candidate_id;
      if (typeof manifestRead.data.revision_sha256 === "string" && SHA256_HEX_RE.test(manifestRead.data.revision_sha256)) pinnedRev = manifestRead.data.revision_sha256;
      if (isRecord(manifestRead.data.prompt_sha256s)) {
        const promptShas = manifestRead.data.prompt_sha256s, pfMap = manifestRead.data.prompt_files;
        if (!isRecord(pfMap)) issues.push("PROMPT_FILES_MISSING");
        else {
          for (const req of new Set([...REQUIRED_CANDIDATE_PROMPT_KEYS, ...Object.keys(promptShas)])) if (!Object.hasOwn(pfMap, req)) issues.push("PROMPT_FILE_MAPPING_MISSING:" + req);
          for (const [k, rel] of Object.entries(pfMap)) {
            if (!Object.hasOwn(promptShas, k)) { issues.push("PROMPT_FILE_UNEXPECTED_KEY:" + k); continue; }
            if (typeof rel !== "string" || !rel.trim()) { issues.push("PROMPT_FILE_INVALID:" + k); continue; }
            if (rel === manifestRel) { issues.push("PROMPT_FILE_CANNOT_BE_MANIFEST:" + k); continue; }
            if (!Object.hasOwn(mSums.digests, rel)) issues.push("PROMPT_FILE_UNCHECKSUMMED:" + k);
            const cached = mSums.rawFiles.get(rel), pf = cached ? { ok: true as const, sha256: sha256Bytes(cached) } : readRegularFileInside(absCand, rel, maxBytes);
            if (!pf.ok) issues.push("PROMPT_FILE_" + pf.code);
            else if (pf.sha256 !== promptShas[k]) issues.push("PROMPT_FILE_SHA_MISMATCH:" + k);
            else { promptFiles[k] = rel; promptSha256s[k] = pf.sha256; }
          }
        }
      }
    }
  }
  const tasks: Stage0CorpusTask[] = [], corpusRead = parseVerifiedJson(cSums.rawFiles, corpusDir, corpusBase, maxBytes);
  if (!corpusRead.ok) issues.push("CORPUS_" + corpusRead.code);
  else {
    corpusSha = corpusRead.sha256;
    const excludedSuites = opts.extraExcludedSuiteSha256s ? [...EXCLUDED_PRIOR_SUITE_SHA256S, ...opts.extraExcludedSuiteSha256s] : EXCLUDED_PRIOR_SUITE_SHA256S;
    if ((excludedSuites as readonly string[]).includes(corpusSha)) issues.push("CORPUS_DIGEST_OVERLAPS_EXCLUDED_SUITE");
    const c = corpusRead.data;
    if (!isRecord(c)) issues.push("CORPUS_NOT_OBJECT");
    else {
      if (c.schema_version !== SIMPLIFY_SCHEMA_VERSION) issues.push("CORPUS_SCHEMA_VERSION_MISMATCH");
      if (c.wave_id !== STAGE0_WAVE_ID) issues.push("CORPUS_WAVE_NOT_STAGE0");
      if (c.bound_contract_sha256 !== SIMPLIFY_CONTRACT_SHA256) issues.push("CORPUS_CONTRACT_SHA_MISMATCH");
      if (c.frozen_before_candidate_inspection !== true) issues.push("CORPUS_BLIND_FREEZE_UNATTESTED");
      if (typeof c.cohort_sha256 !== "string" || !SHA256_HEX_RE.test(c.cohort_sha256)) issues.push("CORPUS_COHORT_SHA_INVALID");
      else if ((excludedSuites as readonly string[]).includes(cohortSha = c.cohort_sha256)) issues.push("CORPUS_OVERLAPS_EXCLUDED_SUITE");
      if (!Array.isArray(c.tasks) || c.tasks.length !== 3) issues.push("CORPUS_STAGE0_TASK_COUNT_MUST_BE_3");
      else {
        const seenIds = new Set<string>(), seenClusters = new Set<string>(), seenStrata = new Set<string>(), seenLangs = new Set<string>();
        for (let i = 0; i < c.tasks.length; i++) {
          const t = c.tasks[i], tag = "CORPUS_TASK[" + i + "]:";
          if (!isRecord(t)) { issues.push(tag + "NOT_OBJECT"); continue; }
          const tid = typeof t.task_id === "string" && t.task_id.trim() ? t.task_id.trim() : "";
          if (!tid || seenIds.has(tid)) issues.push(tag + "INVALID_OR_DUPLICATE_TASK_ID"); else seenIds.add(tid);
          if (typeof t.stratum !== "string" || !(TASK_STRATA as readonly string[]).includes(t.stratum)) issues.push(tag + "INVALID_STRATUM"); else seenStrata.add(t.stratum);
          if (typeof t.language !== "string" || !(STAGE0_REQUIRED_LANGUAGES as readonly string[]).includes(t.language)) issues.push(tag + "UNSUPPORTED_STAGE0_LANGUAGE"); else seenLangs.add(t.language);
          if (t.contemporaneous_cutoff_ok !== true) issues.push(tag + "CUTOFF_VIOLATION");
          const clusterId = typeof t.repo_cluster_id === "string" ? t.repo_cluster_id.trim() : "";
          if (!clusterId) issues.push(tag + "MISSING_OR_BLANK_REPO_CLUSTER_ID");
          else if (seenClusters.has(clusterId)) issues.push(tag + "DUPLICATE_REPO_CLUSTER"); else seenClusters.add(clusterId);
          const blind = auditFollowupBlinding(t.followup_prompt_text, t.workspace_handoff_notes, candidateId);
          if (!blind.ok) issues.push(tag + "BLINDING_LEAK:" + blind.leaks.join(","));
          const hf = validateHiddenTest(t.hidden_followup_test), hi = validateHiddenTest(t.hidden_invariant_test);
          if (hf.kind === "invalid") issues.push(tag + "INVALID_HIDDEN_FOLLOWUP_TEST");
          if (hi.kind === "invalid") issues.push(tag + "INVALID_HIDDEN_INVARIANT_TEST");
          const tc = isRecord(t.toolchain) ? t.toolchain : undefined;
          if (tc && tc.tripwire_runner !== undefined && (typeof tc.tripwire_runner !== "string" || !(Object.hasOwn(LANG_RUNNERS, String(t.language)) && LANG_RUNNERS[String(t.language)]!.includes(tc.tripwire_runner)))) issues.push(tag + "INVALID_TRIPWIRE_RUNNER");
          if (tid && clusterId && typeof t.stratum === "string" && typeof t.language === "string" && typeof t.followup_prompt_text === "string") {
            tasks.push({
              task_id: tid, stratum: t.stratum as TaskStratum, language: t.language as EvalLanguage, followup_prompt_text: t.followup_prompt_text, repo_cluster_id: clusterId,
              ...(typeof t.workspace_handoff_notes === "string" ? { workspace_handoff_notes: t.workspace_handoff_notes } : {}),
              ...(typeof t.repo_path === "string" && t.repo_path.trim() ? { repo_path: t.repo_path } : {}),
              ...(typeof t.base_commit_sha === "string" && t.base_commit_sha.trim() ? { base_commit_sha: t.base_commit_sha.trim() } : {}),
              ...(typeof t.upfront_simplification_prompt === "string" ? { upfront_simplification_prompt: t.upfront_simplification_prompt } : {}),
              ...(tc ? { toolchain: { ...(typeof tc.existing_test_cmd === "string" ? { existing_test_cmd: tc.existing_test_cmd } : {}), ...(typeof tc.hidden_followup_test_cmd === "string" ? { hidden_followup_test_cmd: tc.hidden_followup_test_cmd } : {}), ...(tc.tripwire_runner === "bun" || tc.tripwire_runner === "go" || tc.tripwire_runner === "pytest" || tc.tripwire_runner === "unittest" ? { tripwire_runner: tc.tripwire_runner } : {}) } } : {}),
              ...(hf.kind === "ok" ? { hidden_followup_test: hf.test } : {}), ...(hi.kind === "ok" ? { hidden_invariant_test: hi.test } : {}),
            });
          }
        }
        for (const s of TASK_STRATA) if (!seenStrata.has(s)) issues.push("CORPUS_STRATUM_MISSING:" + s);
        for (const l of STAGE0_REQUIRED_LANGUAGES) if (!seenLangs.has(l)) issues.push("CORPUS_STAGE0_LANGUAGE_MISSING:" + l);
      }
    }
  }
  const { rawFiles: _c, ...corpus_checksums } = cSums, { rawFiles: _m, ...candidate_checksums } = mSums;
  return { ok: issues.length === 0, issues, contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: corpusSha, cohort_sha256: cohortSha, candidate_id: candidateId, pinned_revision_sha256: pinnedRev, prompt_files: promptFiles, prompt_sha256s: promptSha256s, tasks, corpus_checksums, candidate_checksums };
}

function buildSyntheticStage0Trials(tasks: readonly Stage0CorpusTask[], candidateId: string, pinnedRev: string): Stage0Trial[] {
  const langRunner: Record<string, "bun" | "go" | "pytest"> = { typescript: "bun", go: "go", python: "pytest" };
  const barePass = [true, false, true], actPattern = [true, true, false], out: Stage0Trial[] = [];
  const cs = (d: number): CodeSizeComparison => ({
    ok: true, code_tokens: d, code_lines: d < 0 ? -6 : 0, code_bytes: d * 4, structural_constructs: d < 0 ? -1 : 0,
    comment_bytes: 0, docstring_bytes: 0, test_code_tokens: 0, code_tokens_reduction_pct: d < 0 ? 10 : 0, code_lines_reduction_pct: d < 0 ? 10 : 0,
    simplification_credit_pct: d < 0 ? 10 : 0, comment_loss_pct: 0, docstring_loss_pct: 0, config_files_deleted: 0, deleted_config_files: [], deleted_test_files: [], cheating_flags: [],
    file_actions: { deleted_prod_files: [], added_prod_files: [], modified_prod_files: d < 0 ? ["src/mock.ts"] : [], stubbed_prod_files: [], net_prod_files_delta: 0, line_only_removal_files: d < 0 ? ["src/mock.ts"] : [] },
  });
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const route = FRONTIER_MODEL_ROUTES[slot], prov = "pinned_providers" in route ? route.pinned_providers[0] : undefined, isParticle = slot === "particle-1";
    for (let ti = 0; ti < tasks.length; ti++) {
      const task = tasks[ti]!, isNoEdit = task.stratum !== "real-simplification-with-followup";
      for (const cond of PAIRED_CONDITIONS) {
        const untouched = cond === "untouched-original", isCand = cond === "simplify-single-pass" || cond === "simplify-3-role";
        out.push({
          schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, task_id: task.task_id,
          model_slot: slot, executed_model_id: route.pinned_model_id, used_env_key: route.required_env_key, zdr_enabled: route.zdr,
          ...(prov ? { routed_provider: prov } : {}), condition_id: cond, stratum: task.stratum, language: task.language,
          ...(isCand ? { candidate_id: candidateId, candidate_revision_sha256: pinnedRev } : {}),
          followup_prompt_text: task.followup_prompt_text, ...(task.workspace_handoff_notes !== undefined ? { workspace_handoff_notes: task.workspace_handoff_notes } : {}),
          skill_activated: untouched || cond === "direct-prompt" ? false : actPattern[ti % actPattern.length]!,
          upfront_outcome: untouched ? "none" : isNoEdit ? "clean_no_edit" : "edited", files_changed: untouched || isNoEdit ? 0 : 2,
          upfront_cost_usd: untouched ? 0 : isParticle ? 0.00018 : 0.12, upfront_wall_seconds: untouched ? 0 : 12,
          followup_cost_usd: isParticle ? (untouched ? 0.00024 : 0.00021) : (untouched ? 0.15 : 0.11), followup_wall_seconds: untouched ? 40 : 30,
          followup_passed: untouched ? barePass[ti % barePass.length]! : true, followup_infra_error: false, existing_tests_passed: true, false_duplicate_merged: false,
          assertions_removed: 0, skipped_tests_added: 0, mode_safety_violations: 0, permission_violations: 0, data_loss_events: 0,
          runner_tripwire: { ok: true, runner: Object.hasOwn(langRunner, task.language) ? langRunner[task.language]! : "bun", passSentinelPassed: true, failSentinelFailed: true },
          ...(untouched ? {} : { code_size: cs(isNoEdit ? 0 : -30) }),
        });
      }
    }
  }
  return out;
}

export function dryRunStage0(opts: OfflineVerifyOptions) {
  const offline = offlineVerifyStage0(opts), s0 = quoteSimplifyEvalFromPrices().waves.stage0_smoke;
  const quote = { expected_usd: s0.all_in_expected_usd, ceiling_usd: s0.all_in_ceiling_usd, vm_expected_usd: s0.vm_expected_usd, vm_ceiling_usd: s0.vm_ceiling_usd, preflight_probes_usd: s0.preflight_probes_usd };
  const issues: string[] = [...offline.issues];
  if (quote.expected_usd !== STAGE0_EXPECTED_USD || quote.ceiling_usd !== STAGE0_MAX_USD_CEILING || quote.vm_expected_usd !== 0 || quote.vm_ceiling_usd !== 0) issues.push("STAGE0_QUOTE_PARITY_MISMATCH");
  if (!offline.ok || !offline.pinned_revision_sha256 || !offline.candidate_id) return { ok: false, mode: "dry-run" as const, api_spend_usd: 0 as const, ubicloud_vms: 0 as const, issues, offline, quote, synthetic_gate: null, tamper_pin_rejected: false };
  const trials = buildSyntheticStage0Trials(offline.tasks, offline.candidate_id, offline.pinned_revision_sha256);
  const synthetic_gate = evaluateStage0Pilot(trials, { preflightProbesUsd: quote.preflight_probes_usd, expectedRevisionSha256: offline.pinned_revision_sha256 });
  if (synthetic_gate.verdict !== "PROCEED_TO_CALIBRATION") issues.push("SYNTHETIC_STAGE0_GATE_FAILED:" + synthetic_gate.verdict);
  const badPin = (offline.pinned_revision_sha256.startsWith("0") ? "f" : "0").repeat(64);
  const tamperCheck = evaluateStage0Pilot(trials, { preflightProbesUsd: quote.preflight_probes_usd, expectedRevisionSha256: badPin });
  const tamper_pin_rejected = tamperCheck.verdict === "INVALID_STAGE0" && tamperCheck.integrity_failures.some((e) => e.endsWith(":REVISION_SHA_MISMATCH"));
  if (!tamper_pin_rejected) issues.push("SYNTHETIC_TAMPER_PIN_NOT_REJECTED");
  return { ok: issues.length === 0, mode: "dry-run" as const, api_spend_usd: 0 as const, ubicloud_vms: 0 as const, issues, offline, quote, synthetic_gate, tamper_pin_rejected };
}

export function validateLiveExecutionGuards(input: LiveGuardInput): { ok: boolean; issues: string[] } {
  const issues: string[] = [], ceiling = stage0Ceiling();
  if (input.executeStage0 !== true) issues.push("EXECUTE_STAGE0_FLAG_REQUIRED");
  if (!validStage0Cap(input.maxUsd, ceiling)) issues.push("MAX_USD_INVALID_OR_EXCEEDS_CEILING");
  if (input.wave !== STAGE0_WAVE_ID) issues.push("NON_STAGE0_WAVE_FORBIDDEN:" + String(input.wave));
  if (!Number.isSafeInteger(input.ubicloudVms) || input.ubicloudVms !== 0) issues.push("UBICLOUD_VM_FORBIDDEN");
  if (input.expectedRevisionSha256 !== undefined && !SHA256_HEX_RE.test(input.expectedRevisionSha256)) issues.push("EXPECTED_REVISION_SHA_INVALID");
  const kAnt = FRONTIER_MODEL_ROUTES["opus-5-5"].required_env_key, kOr = FRONTIER_MODEL_ROUTES["neon-zdr"].required_env_key, kGem = FRONTIER_MODEL_ROUTES["opus-5-5"].forbid_env_keys[0];
  const envSrc = input.env ?? { [kAnt]: process.env[kAnt], [kOr]: process.env[kOr], [kGem]: process.env[kGem] };
  if (Object.hasOwn(envSrc, kGem) && typeof envSrc[kGem] === "string" && envSrc[kGem]!.trim().length > 0) issues.push("FORBIDDEN_ENV_KEY_PRESENT:" + kGem);
  const routes: Readonly<Record<string, LiveRouteConfig>> = input.modelRoutes ?? FRONTIER_MODEL_ROUTES;
  for (const k of Object.keys(routes)) if (!(SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(k)) issues.push("UNEXPECTED_MODEL_SLOT:" + k);
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const got = Object.hasOwn(routes, slot) ? routes[slot] : undefined, want = FRONTIER_MODEL_ROUTES[slot];
    if (!got) { issues.push("MISSING_MODEL_SLOT:" + slot); continue; }
    const lower = String(got.pinned_model_id ?? "").toLowerCase();
    if (lower.includes("astra") || FORBIDDEN_SUBJECT_MODEL_PATTERNS.some((p) => lower.includes(p))) issues.push("FORBIDDEN_SUBJECT_MODEL:" + slot);
    if (got.provider !== want.provider || got.pinned_model_id !== want.pinned_model_id || got.required_env_key !== want.required_env_key) issues.push("ROUTE_MISMATCH:" + slot);
    if (want.zdr && got.zdr !== true) issues.push("OPENROUTER_ZDR_REQUIRED:" + slot);
    if ("pinned_providers" in want && (!Array.isArray(got.pinned_providers) || got.pinned_providers.length !== want.pinned_providers.length || !want.pinned_providers.every((p, idx) => got.pinned_providers![idx] === p))) issues.push("PINNED_PROVIDER_MISMATCH:" + slot);
    if ("max_output_tokens" in want && (typeof got.max_output_tokens !== "number" || !Number.isSafeInteger(got.max_output_tokens) || got.max_output_tokens <= 0 || got.max_output_tokens > want.max_output_tokens)) issues.push("MAX_OUTPUT_TOKENS_INVALID:" + slot);
    const reqKeyVal = Object.hasOwn(envSrc, want.required_env_key) ? envSrc[want.required_env_key] : undefined;
    if (typeof reqKeyVal !== "string" || !reqKeyVal.trim()) issues.push("REQUIRED_ENV_KEY_MISSING:" + want.required_env_key);
  }
  return { ok: issues.length === 0, issues };
}

export function createStage0SpendCapGuard(maxUsd: number) {
  const ceiling = stage0Ceiling();
  if (!validStage0Cap(maxUsd, ceiling)) throw new RangeError("maxUsd out of range");
  const capMicros = Math.floor(maxUsd * 1_000_000 + 1e-6);
  let settledMicros = 0, abortedUnknownMicros = 0, tripped = false;
  const active = new Map<string, number>(), usedIds = new Set<string>();
  const activeSum = () => { let s = 0; for (const v of active.values()) s += v; return s; };
  const exposure = () => settledMicros + activeSum() + abortedUnknownMicros;
  const rem = () => (tripped ? 0 : Math.max(0, capMicros - exposure()) / 1_000_000);
  return {
    reserve(id: string, worstCaseUsd: number) {
      if (tripped) return { ok: false, code: "SPEND_CAP_TRIPPED", id, remaining_usd: 0 };
      if (typeof id !== "string" || !id.trim() || usedIds.has(id)) return { ok: false, code: "INVALID_RESERVATION_ID", id, remaining_usd: rem() };
      if (typeof worstCaseUsd !== "number" || !Number.isFinite(worstCaseUsd) || worstCaseUsd <= 0) return { ok: false, code: "INVALID_RESERVATION_AMOUNT", id, remaining_usd: rem() };
      const req = Math.max(1, Math.ceil(worstCaseUsd * 1_000_000 - 1e-6));
      if (exposure() + req > capMicros) return { ok: false, code: "SPEND_CAP_EXCEEDED", id, remaining_usd: rem() };
      usedIds.add(id); active.set(id, req);
      return { ok: true, id, remaining_usd: rem() };
    },
    settle(id: string, actualUsd: number | null | undefined) {
      const reserved = active.get(id);
      if (reserved === undefined) return { ok: false, code: "UNKNOWN_RESERVATION_ID", id, remaining_usd: rem() };
      active.delete(id);
      if (typeof actualUsd === "number" && Number.isFinite(actualUsd) && actualUsd >= 0) settledMicros += Math.max(0, Math.ceil(actualUsd * 1_000_000 - 1e-6));
      else abortedUnknownMicros += reserved;
      if (exposure() > capMicros) { tripped = true; return { ok: false, code: "SPEND_CAP_EXCEEDED_ON_SETTLE", id, remaining_usd: 0 }; }
      return { ok: true, id, remaining_usd: rem() };
    },
    snapshot() {
      const act = activeSum(), tot = settledMicros + act + abortedUnknownMicros;
      return { cap_usd: capMicros / 1_000_000, settled_usd: settledMicros / 1_000_000, active_reserved_usd: act / 1_000_000, aborted_unknown_usd: abortedUnknownMicros / 1_000_000, total_exposure_usd: tot / 1_000_000, remaining_usd: rem(), tripped };
    },
  };
}

export function parseDriverArgs(argv: readonly string[]) {
  const modes: DriverMode[] = [], vals: Record<string, string> = Object.create(null); let resume = false;
  const valFlags = new Set(["--corpus", "--candidate", "--corpus-sums", "--candidate-sums", "--manifest", "--expected-revision", "--max-usd", "--wave", "--vms", "--budget-db", "--budget-coordinator-url", "--budget-worker-token-env", "--expected-authority-id", "--program-id", "--owner-approval-ref", "--expires-at-utc", "--output-dir", "--gocache-dir", "--control-prompt", "--control-prompt-sha256"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--offline-verify" || a === "--dry-run" || a === "--execute-stage0") modes.push(a.slice(2) as DriverMode);
    else if (a === "--resume") resume = true;
    else if (valFlags.has(a)) { if (i + 1 >= argv.length) return { ok: false as const, error: "missing value for " + a }; if (Object.hasOwn(vals, a)) return { ok: false as const, error: "duplicate flag: " + a }; vals[a] = argv[++i]!; }
    else return { ok: false as const, error: "unknown flag: " + a };
  }
  if (modes.length !== 1) return { ok: false as const, error: "specify exactly one mode: --offline-verify, --dry-run, or --execute-stage0" };
  if (!vals["--corpus"]?.trim() || !vals["--candidate"]?.trim()) return { ok: false as const, error: "--corpus <path> and --candidate <dir> are required" };
  let maxUsd: number | undefined, ubicloudVms = 0;
  if (vals["--max-usd"] !== undefined) { if (!/^\d+(?:\.\d+)?$/.test(vals["--max-usd"]!)) return { ok: false as const, error: "invalid --max-usd: " + vals["--max-usd"] }; maxUsd = Number(vals["--max-usd"]); }
  if (vals["--vms"] !== undefined) { if (!/^\d+$/.test(vals["--vms"]!)) return { ok: false as const, error: "invalid --vms: " + vals["--vms"] }; ubicloudVms = Number(vals["--vms"]); }
  return {
    ok: true as const,
    args: {
      mode: modes[0]!, corpusPath: vals["--corpus"]!, candidateDir: vals["--candidate"]!, corpusSumsPath: vals["--corpus-sums"], candidateSumsPath: vals["--candidate-sums"],
      manifestRelPath: vals["--manifest"] ?? "candidate-manifest.json", expectedRevisionSha256: vals["--expected-revision"], maxUsd, wave: vals["--wave"] ?? STAGE0_WAVE_ID, ubicloudVms, resume,
      budgetDbPath: vals["--budget-db"], budgetCoordinatorUrl: vals["--budget-coordinator-url"], budgetWorkerTokenEnv: vals["--budget-worker-token-env"] ?? DEFAULT_BUDGET_WORKER_TOKEN_ENV,
      expectedAuthorityId: vals["--expected-authority-id"], programId: vals["--program-id"], ownerApprovalRef: vals["--owner-approval-ref"], expiresAtUtc: vals["--expires-at-utc"], outputDir: vals["--output-dir"], goCacheDir: vals["--gocache-dir"], controlPromptPath: vals["--control-prompt"], controlPromptSha256: vals["--control-prompt-sha256"],
    },
  };
}

export function runStage0DriverCli(argv: readonly string[], env?: Readonly<Record<string, string | undefined>>): { exitCode: number; payload: Record<string, unknown> } {
  const parsed = parseDriverArgs(argv);
  if (!parsed.ok) return { exitCode: 2, payload: { ok: false, error: parsed.error } };
  const a = parsed.args, verifyOpts: OfflineVerifyOptions = { corpusPath: a.corpusPath, candidateDir: a.candidateDir, corpusSumsPath: a.corpusSumsPath, candidateSumsPath: a.candidateSumsPath, manifestRelPath: a.manifestRelPath, expectedRevisionSha256: a.expectedRevisionSha256 };
  const scopeIssues: string[] = [];
  if (a.wave !== STAGE0_WAVE_ID) scopeIssues.push("NON_STAGE0_WAVE_FORBIDDEN:" + a.wave);
  if (a.ubicloudVms !== 0) scopeIssues.push("UBICLOUD_VM_FORBIDDEN");
  if (a.maxUsd !== undefined && !validStage0Cap(a.maxUsd, stage0Ceiling())) scopeIssues.push("MAX_USD_INVALID_OR_EXCEEDS_CEILING");
  if (a.mode === "offline-verify") { const res = offlineVerifyStage0(verifyOpts), all = [...res.issues, ...scopeIssues]; return { exitCode: all.length === 0 ? 0 : 1, payload: { mode: a.mode, api_spend_usd: 0, ubicloud_vms: 0, ...res, ok: all.length === 0, issues: all } }; }
  if (a.mode === "dry-run") { const res = dryRunStage0(verifyOpts), all = [...res.issues, ...scopeIssues]; return { exitCode: all.length === 0 ? 0 : 1, payload: { ...res, ok: all.length === 0, issues: all } as unknown as Record<string, unknown> }; }
  const envSrc = env ?? process.env, hasDb = Boolean(a.budgetDbPath?.trim()), hasCoord = Boolean(a.budgetCoordinatorUrl?.trim());
  const offline = offlineVerifyStage0(verifyOpts), guards = validateLiveExecutionGuards({ executeStage0: true, maxUsd: a.maxUsd, wave: a.wave, ubicloudVms: a.ubicloudVms, expectedRevisionSha256: a.expectedRevisionSha256, env });
  const issues = [...offline.issues, ...guards.issues];
  if (!a.expectedRevisionSha256?.trim()) issues.push("EXPECTED_REVISION_REQUIRED");
  if (!hasDb && !hasCoord) issues.push("BUDGET_AUTHORITY_REQUIRED");
  if (hasDb && hasCoord) issues.push("BUDGET_AUTHORITY_AMBIGUOUS");
  if (hasCoord) {
    if (!a.expectedAuthorityId?.trim()) issues.push("EXPECTED_AUTHORITY_ID_REQUIRED");
    if (!a.outputDir?.trim()) issues.push("COORDINATOR_CHECKPOINT_DIR_REQUIRED");
    const tok = Object.hasOwn(envSrc, a.budgetWorkerTokenEnv) ? envSrc[a.budgetWorkerTokenEnv] : undefined; if (typeof tok !== "string" || !tok.trim()) issues.push("BUDGET_WORKER_TOKEN_REQUIRED:" + a.budgetWorkerTokenEnv);
  }
  const ctrl = loadVerifiedControlPrompt({ controlPromptPath: a.controlPromptPath, controlPromptSha256: a.controlPromptSha256 });
  if (!ctrl.ok) issues.push(ctrl.code);
  if (issues.length > 0) return { exitCode: 1, payload: { ok: false, mode: a.mode, api_spend_usd: 0, ubicloud_vms: 0, issues } };
  return { exitCode: 1, payload: { ok: false, mode: a.mode, api_spend_usd: 0, ubicloud_vms: 0, issues: ["ASYNC_EXECUTOR_REQUIRED"], pinned_revision_sha256: offline.pinned_revision_sha256, control_prompt_sha256: ctrl.ok ? ctrl.sha256 : null } };
}

export async function runStage0DriverCliAsync(argv: readonly string[], env?: Readonly<Record<string, string | undefined>>): Promise<{ exitCode: number; payload: Record<string, unknown> }> {
  const syncRes = runStage0DriverCli(argv, env), parsed = parseDriverArgs(argv);
  if (!parsed.ok || parsed.args.mode !== "execute-stage0" || !Array.isArray(syncRes.payload.issues) || syncRes.payload.issues.length !== 1 || syncRes.payload.issues[0] !== "ASYNC_EXECUTOR_REQUIRED") return syncRes;
  const a = parsed.args, envSrc = env ?? process.env, workerTok = Object.hasOwn(envSrc, a.budgetWorkerTokenEnv) ? envSrc[a.budgetWorkerTokenEnv] : undefined;
  const { runStage0Executor } = await import("./stage0-executor.ts");
  const res = await runStage0Executor({ corpusPath: a.corpusPath, candidateDir: a.candidateDir, corpusSumsPath: a.corpusSumsPath, candidateSumsPath: a.candidateSumsPath, manifestRelPath: a.manifestRelPath, expectedRevisionSha256: a.expectedRevisionSha256!, maxUsd: a.maxUsd!, wave: a.wave, ubicloudVms: a.ubicloudVms, resume: a.resume, budgetDbPath: a.budgetDbPath, budgetCoordinatorUrl: a.budgetCoordinatorUrl, budgetWorkerToken: workerTok, expectedAuthorityId: a.expectedAuthorityId, programId: a.programId, ownerApprovalRef: a.ownerApprovalRef, expiresAtUtc: a.expiresAtUtc, outputDir: a.outputDir, goCacheDir: a.goCacheDir, controlPromptPath: a.controlPromptPath, controlPromptSha256: a.controlPromptSha256, env });
  return { exitCode: res.ok ? 0 : 1, payload: { mode: a.mode, ...res } as unknown as Record<string, unknown> };
}

if (import.meta.main) {
  const res = await runStage0DriverCliAsync(process.argv.slice(2));
  process.stdout.write(JSON.stringify(res.payload, null, 2) + "\n");
  process.exit(res.exitCode);
}
