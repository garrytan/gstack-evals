// A workbench loop's config and the checks compare open runs before anything is recorded (workbench plan v2, section 1).
// A loop is one skill's R132 run of quick looks: up to 20 tries, each at most $100 and one day, on a fixed dev slice,
// with a held-out slice that compare never opens. Open refuses a loop with no no-gstack arm (R44), no exposure
// detector, or dev and held-out slices that share a task. It freezes the smallest effect that would change the decision
// and the per-try smallest detectable difference (MDD) at a conservative SD, and refuses the loop when one try cannot
// detect that effect (T3). It also sizes the real-model smoke, one unit per arm and model, inside the try's cap (T9):
// every lease is sized at the session allowance, so the metering proxy never cap-stops a try mid-run.
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { canonical } from "../trial/cache.ts";
import { minimumDetectable, type PowerDesign } from "../runner/stats/sizing.ts";
import { ITEM_NAME, type Quote } from "../runner/ledger/record.ts";

export const MAX_TRY_USD = 100;
export const MAX_TRY_HOURS = 24;
export const MAX_TRIES = 20;
/** The arm roles every try runs: the edit under test, the current best, and the plain no-gstack arm (R44). */
export const ARM_ROLES = ["candidate", "best", "none"] as const;
export type ArmRole = (typeof ARM_ROLES)[number];
/** A keep needs the paired 95% interval's lower end above zero, so the MDD is sized one-sided at 2.5% and 80% power. */
export const DEFAULT_DESIGN: PowerDesign = { alpha: 0.025, power: 0.8 };

export type Host = "claude" | "codex";
export type ExecutionOrder = "sequential" | "interleaved";

export interface InterleavedPair {
  /** 0-based index of this unit pair in the interleaved schedule. */
  pair_index: number;
  /** The unit / task identifier executed in this window. */
  unit: string;
  /** Balanced arm ordering for this unit in the same time window. */
  pair_order: readonly ["best", "candidate"] | readonly ["candidate", "best"];
  first: "best" | "candidate";
  second: "best" | "candidate";
}

export interface InterleavedRunEntry {
  /** 0-based global slot across all paired arm executions. */
  slot: number;
  pair_index: number;
  unit: string;
  arm: "best" | "candidate";
}

export interface InterleavedSchedule {
  seed: string;
  units: string[];
  pairs: InterleavedPair[];
  entries: InterleavedRunEntry[];
  balance: { best_first: number; candidate_first: number };
}

export interface ReviewUnitsRunnerConfig {
  kind: "review-units";
  suite: string;
  units: string[];
  /** owner/repo=clone path, as review-units --source takes them. */
  sources: string[];
  timeout_s: number;
  /** The gstack-evals commit the arms run on; the review-units parser and told prompt are pinned by the code at this sha. */
  evals_sha: string;
  /** review-units --codex-arms for Codex CLI models: each arm's effort, settings and the pinned Codex binary. */
  codex_arms?: string;
  /** review-units --sealed-root for a sealed suite's stub: the absolute directory outside the repo that holds the suite. */
  sealed_root?: string;
  /** owner/repo=<branch>, forwarded as review-units --base-branch; omitted, review-units uses DEFAULT_BRANCHES. */
  base_branches?: string[];
  /** owner/repo=<command>, forwarded as review-units --install; omitted, review-units defaults to bun install --frozen-lockfile. */
  installs?: string[];
  /** owner/repo=<command>, forwarded as review-units --test; omitted, review-units defaults to bun test. */
  tests?: string[];
  /** Whether host claude runs with the Codex second-model voice; default false (passes --no-voice to review-units). */
  voice?: boolean;
}

export interface L1RunnerConfig {
  kind: "l1";
  /** The task set the prepare command materializes, as a session-key pin. */
  task_set: string;
  timeout_s: number;
  evals_sha: string;
  /** The loop's prepare command: it reads the request file named by WORKBENCH_REQUEST and builds the run dir for launch.sh. */
  prepare_argv: string[];
  /**
   * quick/laneb/l1/table.ts's table config as a template, relative to the checkout: every jobs[].dir and sessions[] path
   * starts with "{run}/", which each step replaces with its own run dir, so a table only ever reads the run it graded.
   */
  table_config: string;
  /** launch.sh's VM metering, set on every launch: the VM's rate and the hours each reserve block covers. */
  vm_usd_per_hour: number;
  vm_reserve_hours: number;
  /** The L1 arm name each role runs as. */
  arm_map: Record<"candidate" | "best" | "none", string>;
}

export interface H2hRunnerConfig {
  kind: "h2h";
  /** Path to staged sm-unit.v1 unit directories or a units.json manifest beside them (validated in preflight). */
  units_dir: string;
  /** The gstack-evals commit the arms run on; pins the h2h session runner and scorer code. */
  evals_sha: string;
  /** Per-session wall timeout in seconds (at least 60). */
  timeout_s: number;
  /** Max concurrent sessions (whole number >= 1; default 1). */
  concurrency?: number;
  /** Per-session spend cap in USD (positive, at most session_allowance_usd; defaults to session_allowance_usd). */
  per_session_cap_usd?: number;
  /** Root directory for isolated per-arm homes (never host ~/.claude); defaults to a per-run isolated subdir. */
  arm_homes?: string;
  /** GitHub owner/repo or local clone path for gstack (defaults to skill.repo, e.g. garrytan/gstack). */
  gstack_repo?: string;
  /** Optional command that installs an arm into its isolated home (reads WORKBENCH_ARM_INSTALL and H2H_ARM_HOME). */
  install_argv?: string[];
  /** Execution backend: local Docker (default) or Ubicloud VM with metered VM hours. */
  execution?: "docker" | "ubicloud";
  /** Required batch runner command (reads WORKBENCH_REQUEST and meters live API/VM spend into LEDGER). */
  run_argv: string[];
  /** Ubicloud VM metering (required when execution is ubicloud). */
  vm_usd_per_hour?: number;
  vm_reserve_hours?: number;
  /** Default unit entry when units_dir has no units.json manifest naming each unit's entry (default "bug"). */
  default_entry?: "bug" | "feature";
  /** Optional non-sealed held-out unit ids staged under units_dir to verify in preflight without exposing bodies in dev_slice. */
  heldout_units?: string[];
  /** Require genuine unforced activation markers (hooks, Skill, SKILL.md read, native slash-command skillUse); never count installed-pack alone. Defaults to true. */
  strict_exposure?: boolean;
}

export type RunnerConfig = ReviewUnitsRunnerConfig | L1RunnerConfig | H2hRunnerConfig;

export type GraderConfig =
  /** The runner's own deterministic outcome: the L1 verifier reward, or a review-units session's check. */
  | { kind: "native"; id: string }
  /**
   * A scorer command that reads sessions.jsonl and writes scores.jsonl. sha256 pins its script: argv[1] when argv[0] is a
   * runtime such as bun, node or python3, otherwise argv[0] written as a path (graderScript in arms.ts).
   */
  | { kind: "command"; id: string; argv: string[]; sha256: string };

export type ExposureConfig =
  /** The adapter's own signal that the session opened the arm's skill, plus a procedure pattern its transcript must hold. */
  | { kind: "opened"; procedure_pattern: string; min_rate: number }
  | { kind: "transcript-regex"; open_pattern: string; procedure_pattern: string; min_rate: number }
  /** The harness's own structured signals, for a runner with no transcript (L1): the skill loaded and its procedure record is complete. */
  | { kind: "harness"; min_rate: number };

export interface LoopConfig {
  schema: 1;
  loop_id: string;
  skill: { name: string; repo: string; path: string; base_sha: string };
  models: { id: string; host: Host }[];
  runner: RunnerConfig;
  arms: string[];
  /** tasks[0] must be a task the skill fires on: each try's smoke runs one session per gstack arm and model on it alone, and no exposure there stops the try. */
  dev_slice: { tasks: string[]; task_digests: string[] };
  heldout_slice: { tasks: number; task_digests: string[] };
  grader: GraderConfig;
  exposure: ExposureConfig | null;
  trials_per_task: number;
  per_try_cap_usd: number;
  session_allowance_usd: number;
  /** The measured cost of one real session, from a pilot or an earlier run; sizes the tier 1 smoke. */
  smoke_session_usd: number;
  /** Hours one try takes end to end, the arms' sessions on the runner host included. */
  try_hours: number;
  /** How try 0 (the uncached A/A baseline-seeding try) runs its grid: "combined" (default, every arm in one lease under per_try_cap_usd) or "per-arm" (try 0 runs smoke plus each uncached arm in its own <= per_try_cap_usd lease; steady-state tries fit smoke worst case, minimum grid round, and expected spend under per_try_cap_usd). */
  baseline_seeding?: "combined" | "per-arm";
  /** Paired execution schedule: "sequential" (default, backwards-compatible) or "interleaved" (pairs best and candidate per unit in the same time window with balanced alternation). */
  execution_order?: ExecutionOrder;
  ledger: { item: string };
  decision: { min_effect: number; sd_conservative: number; keep: "per-model" | "joint" };
  approval: Quote;
}

/** What open freezes beside the config: the slices' digests, the MDD, the smoke and try worst cases. */
export interface Frozen {
  config_sha256: string;
  dev_slice_digest: string;
  heldout_slice_digest: string;
  design: PowerDesign;
  min_effect: number;
  sd_conservative: number;
  mdd: number;
  /** The tier 1 smoke's worst case, one unit per arm and model at the allowance, inside the try cap. */
  smoke_micros: number;
  /** The smoke's expected cost at the measured cost of one session. */
  smoke_expected_micros: number;
  try_worst_micros: number;
  baseline_seeding?: "per-arm";
  /** Under baseline_seeding "per-arm", the summed worst-case lease reservations across try 0's sequential smoke + per-arm grid steps. */
  seeding_worst_micros?: number;
  /** Under baseline_seeding "per-arm", try 0's expected spend across all smoke + grid sessions at smoke_session_usd plus step VM overhead. */
  seeding_expected_micros?: number;
  /** Recorded when execution_order is "interleaved". */
  execution_order?: "interleaved";
  keep: "per-model" | "joint";
}

export interface LoopProblem {
  code: "E_LOOP_CONFIG" | "E_LOOP_NO_NONE_ARM" | "E_LOOP_NO_EXPOSURE" | "E_LOOP_SLICE_OVERLAP" | "E_LOOP_MDD" | "E_LOOP_TRY_CAP";
  message: string;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
export const sliceDigest = (taskDigests: readonly string[]) => sha(canonical([...taskDigests].sort()));

/**
 * Builds a deterministic interleaved paired schedule for (best, candidate) across units.
 * Units are ordered by SHA-256(seed, unit) independent of input ordering, and consecutive pairs
 * strictly alternate best-first and candidate-first so best_first and candidate_first differ by at most 1.
 */
export function buildInterleavedSchedule(units: readonly string[], seed: string): InterleavedSchedule {
  if (typeof seed !== "string" || !seed.trim()) {
    throw new Error("buildInterleavedSchedule requires a non-empty seed");
  }
  if (!Array.isArray(units)) {
    throw new Error("buildInterleavedSchedule requires an array of unit ids");
  }
  const seen = new Set<string>();
  for (const unit of units) {
    if (typeof unit !== "string" || !unit.trim()) {
      throw new Error("buildInterleavedSchedule requires non-empty string unit ids");
    }
    if (seen.has(unit)) {
      throw new Error("buildInterleavedSchedule received duplicate unit id: " + unit);
    }
    seen.add(unit);
  }
  const orderedUnits = [...units]
    .map((unit) => ({ unit, rank: sha(seed + " unit " + unit) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0))
    .map((x) => x.unit);

  const startCandidateFirst = (createHash("sha256").update(seed + " polarity").digest()[0]! & 1) === 1;
  const pairs: InterleavedPair[] = [];
  const entries: InterleavedRunEntry[] = [];
  let bestFirst = 0;
  let candidateFirst = 0;

  for (let i = 0; i < orderedUnits.length; i++) {
    const unit = orderedUnits[i]!;
    const isCandidateFirst = i % 2 === 0 ? startCandidateFirst : !startCandidateFirst;
    const pairOrder: readonly ["best", "candidate"] | readonly ["candidate", "best"] = isCandidateFirst
      ? ["candidate", "best"]
      : ["best", "candidate"];
    if (isCandidateFirst) candidateFirst += 1;
    else bestFirst += 1;
    pairs.push({
      pair_index: i,
      unit,
      pair_order: pairOrder,
      first: pairOrder[0],
      second: pairOrder[1],
    });
    entries.push(
      { slot: i * 2, pair_index: i, unit, arm: pairOrder[0] },
      { slot: i * 2 + 1, pair_index: i, unit, arm: pairOrder[1] },
    );
  }

  return {
    seed,
    units: orderedUnits,
    pairs,
    entries,
    balance: { best_first: bestFirst, candidate_first: candidateFirst },
  };
}
const SHA40 = /^[0-9a-f]{40}$/;

/** Checks a review-units base branch name against git check-ref-format --branch rules and prompt/shell-safe literals. */
export function isSafeGitBranch(b: string): boolean {
  return (
    b.length > 0 &&
    b !== "@" &&
    b !== "HEAD" &&
    /^[A-Za-z0-9._/+-]+$/.test(b) &&
    !b.startsWith("-") &&
    !b.startsWith("/") &&
    !b.endsWith("/") &&
    !b.endsWith(".") &&
    !b.includes("..") &&
    !b.includes("//") &&
    b.split("/").every((seg) => seg.length > 0 && !seg.startsWith(".") && !seg.endsWith(".lock"))
  );
}
const SHA256 = /^[0-9a-f]{64}$/;
const positive = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x > 0;
const micros = (usdAmount: number) => Math.round(usdAmount * 1_000_000);

/** How long a command stopped at the try's deadline gets to clean up (launch.sh pulls and tears down its VM) before SIGKILL. */
export const DEADLINE_GRACE_MS = 15 * 60 * 1000;
/** launch.sh's lead for reserving the next VM block (VM_EXTEND_LEAD_SEC), which the L1 runner sets on every launch. */
export const L1_VM_LEAD_S = 1800;

/**
 * One L1 launch's worst VM charge: every reserve block launch.sh can ask for while a VM lives through the try's hours and
 * the deadline's cleanup grace. launch.sh asks for block n+1 its lead (at most half a block) before block n runs out, so a
 * VM that lives H hours asks for floor((H + lead) / block) + 1 blocks. Each step launches its own VM, and the step's
 * lease holds this beside its sessions.
 */
export function l1VmMicros(r: Pick<L1RunnerConfig, "vm_usd_per_hour" | "vm_reserve_hours">, tryHours: number): number {
  const lead = Math.min(L1_VM_LEAD_S, (r.vm_reserve_hours * 3600) / 2) / 3600;
  return micros(r.vm_usd_per_hour * r.vm_reserve_hours) * (Math.floor((tryHours + DEADLINE_GRACE_MS / 3_600_000 + lead) / r.vm_reserve_hours) + 1);
}

/** Sessions one try can run at most: every arm on every task, trial and model, plus the smoke's one unit per arm and model. */
export function trySessions(c: Pick<LoopConfig, "arms" | "models" | "dev_slice" | "trials_per_task">): { grid: number; smoke: number } {
  return { grid: c.arms.length * c.models.length * c.dev_slice.tasks.length * c.trials_per_task, smoke: c.arms.filter((a) => a !== "none").length * c.models.length };
}

/** Checks a loop config and computes what open freezes. Problems come back in a fixed order; any problem refuses the loop. */
export function checkLoop(c: LoopConfig): { problems: LoopProblem[]; frozen: Frozen | null } {
  const problems: LoopProblem[] = [];
  const bad = (code: LoopProblem["code"], message: string) => problems.push({ code, message });
  if (c?.schema !== 1) return { problems: [{ code: "E_LOOP_CONFIG", message: "loop.json needs schema 1" }], frozen: null };
  if (typeof c.loop_id !== "string" || !ITEM_NAME.test(c.loop_id)) bad("E_LOOP_CONFIG", "loop_id must be a lowercase name of letters, digits, dots, dashes and underscores");
  if (!c.skill || !/^[a-z][a-z0-9_-]*$/.test(c.skill.name ?? "") || !c.skill.repo || !c.skill.path || !SHA40.test(c.skill.base_sha ?? "")) bad("E_LOOP_CONFIG", "skill needs a name, repo, path and the full 40-character base_sha");
  if (!Array.isArray(c.models) || !c.models.length || c.models.some((m) => !m?.id || (m.host !== "claude" && m.host !== "codex")) || new Set(c.models.map((m) => m.id)).size !== c.models.length) bad("E_LOOP_CONFIG", "models needs one or more distinct {id, host} entries, host claude or codex");
  if (c.runner?.kind !== "review-units" && c.runner?.kind !== "l1" && c.runner?.kind !== "h2h") bad("E_LOOP_CONFIG", "runner.kind must be review-units, l1 or h2h");
  else if (!SHA40.test(c.runner.evals_sha ?? "") || !Number.isSafeInteger(c.runner.timeout_s) || c.runner.timeout_s < 60) bad("E_LOOP_CONFIG", "runner needs evals_sha (the gstack-evals commit the arms run on) and timeout_s of at least 60");
  else if (c.runner.kind === "l1" && (!c.runner.prepare_argv?.length || !c.runner.table_config || !c.runner.task_set || !ARM_ROLES.every((role) => (c.runner as L1RunnerConfig).arm_map?.[role]))) bad("E_LOOP_CONFIG", "an l1 runner needs task_set, prepare_argv, table_config and an arm_map naming the L1 arm for candidate, best and none");
  else if (c.runner.kind === "l1" && new Set(ARM_ROLES.map((role) => (c.runner as L1RunnerConfig).arm_map[role])).size !== ARM_ROLES.length) bad("E_LOOP_CONFIG", "an l1 runner's arm_map names the same L1 arm for two roles, so their sessions could not be told apart: " + JSON.stringify((c.runner as L1RunnerConfig).arm_map));
  else if (c.runner.kind === "l1" && (!positive(c.runner.vm_usd_per_hour) || !positive(c.runner.vm_reserve_hours) || c.runner.vm_reserve_hours * 3600 < 2)) bad("E_LOOP_CONFIG", "an l1 runner needs vm_usd_per_hour and vm_reserve_hours above 0, so launch.sh reserves the VM's hours on the try's lease; without them it starts a billable VM nothing meters");
  else if (c.runner.kind === "l1" && (isAbsolute(c.runner.table_config) || c.runner.table_config.split(/[\\/]/).includes(".."))) bad("E_LOOP_CONFIG", "an l1 runner's table_config is a path relative to the gstack-evals checkout with no .. segment, not " + JSON.stringify(c.runner.table_config));
  else if (c.runner.kind === "review-units") {
    const rr = c.runner;
    const parseRepoPair = (v: unknown): { repo: string; value: string } | null => {
      if (typeof v !== "string" || v.includes("FILL:") || /[\x00-\x1f\x7f]/.test(v)) return null;
      const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)=(.+)$/.exec(v);
      if (!m) return null;
      const owner = m[1]!;
      const repo = m[2]!;
      const value = m[3]!;
      if (repo === "." || repo === ".." || !value.trim()) return null;
      return { repo: owner + "/" + repo, value };
    };
    const duplicateRepo = (entries: readonly string[]): string | null => {
      const seen = new Set<string>();
      for (const entry of entries) {
        const parsed = parseRepoPair(entry);
        if (!parsed) continue;
        if (seen.has(parsed.repo)) return parsed.repo;
        seen.add(parsed.repo);
      }
      return null;
    };
    const sourceRepos = new Set<string>();
    if (rr.sealed_root !== undefined && (typeof rr.sealed_root !== "string" || !isAbsolute(rr.sealed_root) || rr.sealed_root.includes("FILL:"))) bad("E_LOOP_CONFIG", "a review-units runner's sealed_root is an absolute directory outside the repo, not " + JSON.stringify(rr.sealed_root));
    if (typeof rr.suite !== "string" || !rr.suite || rr.suite.includes("FILL:") || !Array.isArray(rr.units) || !rr.units.length || !Array.isArray(rr.sources) || !rr.sources.length) bad("E_LOOP_CONFIG", "a review-units runner needs suite, units and sources with no unfilled FILL: placeholders");
    else if (rr.sources.some((s) => !parseRepoPair(s))) bad("E_LOOP_CONFIG", "every entry of runner.sources must be <owner>/<repo>=<path> with no FILL: placeholder");
    else {
      const dupSource = duplicateRepo(rr.sources);
      if (dupSource) bad("E_LOOP_CONFIG", "runner.sources names " + dupSource + " more than once");
      for (const s of rr.sources) sourceRepos.add(parseRepoPair(s)!.repo);
    }
    if (rr.base_branches !== undefined) {
      if (!Array.isArray(rr.base_branches) || rr.base_branches.some((b) => {
        const parsed = parseRepoPair(b);
        return !parsed || !isSafeGitBranch(parsed.value);
      })) bad("E_LOOP_CONFIG", "runner.base_branches entries must be <owner>/<repo>=<branch> with valid git branch names and no FILL: placeholder");
      else {
        const dupBranch = duplicateRepo(rr.base_branches);
        if (dupBranch) bad("E_LOOP_CONFIG", "runner.base_branches names " + dupBranch + " more than once");
        else if (sourceRepos.size > 0) {
          const unknown = rr.base_branches.map((b) => parseRepoPair(b)!.repo).filter((repo) => !sourceRepos.has(repo));
          if (unknown.length) bad("E_LOOP_CONFIG", "runner.base_branches names " + unknown.join(", ") + ", which is not in runner.sources");
        }
      }
    }
    if (rr.installs !== undefined) {
      if (!Array.isArray(rr.installs) || rr.installs.some((i) => !parseRepoPair(i))) bad("E_LOOP_CONFIG", "runner.installs entries must be <owner>/<repo>=<command> with no FILL: placeholder");
      else {
        const dupInstall = duplicateRepo(rr.installs);
        if (dupInstall) bad("E_LOOP_CONFIG", "runner.installs names " + dupInstall + " more than once");
        else if (sourceRepos.size > 0) {
          const unknown = rr.installs.map((i) => parseRepoPair(i)!.repo).filter((repo) => !sourceRepos.has(repo));
          if (unknown.length) bad("E_LOOP_CONFIG", "runner.installs names " + unknown.join(", ") + ", which is not in runner.sources");
        }
      }
    }
    if (rr.tests !== undefined) {
      if (!Array.isArray(rr.tests) || rr.tests.some((t) => !parseRepoPair(t))) bad("E_LOOP_CONFIG", "runner.tests entries must be <owner>/<repo>=<command> with no FILL: placeholder");
      else {
        const dupTest = duplicateRepo(rr.tests);
        if (dupTest) bad("E_LOOP_CONFIG", "runner.tests names " + dupTest + " more than once");
      }
    }
    if (rr.voice !== undefined && typeof rr.voice !== "boolean") bad("E_LOOP_CONFIG", "runner.voice must be a boolean");
    if (c.models?.some((m) => m.host === "codex") && !rr.codex_arms) bad("E_LOOP_CONFIG", "a review-units runner with a Codex CLI model needs codex_arms, the --codex-arms file that pins each arm's settings and the Codex binary");
  } else if (c.runner.kind === "h2h") {
    const hr = c.runner;
    const hasDotDot = (p: string) => p.split(/[\\/]/).includes("..");
    const argvOk = (a: unknown) => Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === "string" && x.length > 0 && !x.includes("FILL:"));
    if (typeof hr.units_dir !== "string" || !hr.units_dir || hr.units_dir.includes("FILL:") || hasDotDot(hr.units_dir)) bad("E_LOOP_CONFIG", "an h2h runner needs units_dir with no FILL: placeholder or .. traversal segment, not " + JSON.stringify(hr.units_dir));
    if (hr.concurrency !== undefined && (!Number.isSafeInteger(hr.concurrency) || hr.concurrency < 1)) bad("E_LOOP_CONFIG", "an h2h runner's concurrency must be a whole number of at least 1, not " + JSON.stringify(hr.concurrency));
    if (hr.per_session_cap_usd !== undefined && !positive(hr.per_session_cap_usd)) bad("E_LOOP_CONFIG", "an h2h runner's per_session_cap_usd must be positive dollars");
    if (hr.arm_homes !== undefined && (typeof hr.arm_homes !== "string" || !hr.arm_homes || hr.arm_homes.includes("FILL:") || hasDotDot(hr.arm_homes) || /(?:^|\/)\.claude(?:\/|$)/.test(hr.arm_homes))) bad("E_LOOP_CONFIG", "an h2h runner's arm_homes must be an isolated directory outside ~/.claude with no .. segment or FILL: placeholder");
    if (hr.gstack_repo !== undefined && (typeof hr.gstack_repo !== "string" || !hr.gstack_repo || hr.gstack_repo.includes("FILL:"))) bad("E_LOOP_CONFIG", "an h2h runner's gstack_repo must be a non-empty repo or local path with no FILL: placeholder");
    if (hr.install_argv !== undefined && !argvOk(hr.install_argv)) bad("E_LOOP_CONFIG", "an h2h runner's install_argv must be a non-empty command array with no FILL: placeholder");
    if (!argvOk(hr.run_argv)) bad("E_LOOP_CONFIG", "an h2h runner needs run_argv (a non-empty command array with no FILL: placeholder)");
    if (hr.execution !== undefined && hr.execution !== "docker" && hr.execution !== "ubicloud") bad("E_LOOP_CONFIG", 'an h2h runner\'s execution must be "docker" or "ubicloud", not ' + JSON.stringify(hr.execution));
    if (hr.execution === "ubicloud" && (!positive(hr.vm_usd_per_hour) || !positive(hr.vm_reserve_hours) || hr.vm_reserve_hours! * 3600 < 2)) bad("E_LOOP_CONFIG", "an h2h runner on ubicloud needs vm_usd_per_hour and vm_reserve_hours above 0 so VM hours are metered on the try's lease");
    if (hr.execution !== "ubicloud" && (hr.vm_usd_per_hour !== undefined || hr.vm_reserve_hours !== undefined) && (!positive(hr.vm_usd_per_hour) || !positive(hr.vm_reserve_hours) || hr.vm_reserve_hours! * 3600 < 2)) bad("E_LOOP_CONFIG", "an h2h runner's vm_usd_per_hour and vm_reserve_hours must both be positive when set");
    if (hr.default_entry !== undefined && hr.default_entry !== "bug" && hr.default_entry !== "feature") bad("E_LOOP_CONFIG", 'an h2h runner\'s default_entry must be "bug" or "feature"');
    if (hr.strict_exposure !== undefined && typeof hr.strict_exposure !== "boolean") bad("E_LOOP_CONFIG", "an h2h runner's strict_exposure must be a boolean");
    if (hr.heldout_units !== undefined && (!Array.isArray(hr.heldout_units) || !hr.heldout_units.length || new Set(hr.heldout_units).size !== hr.heldout_units.length || hr.heldout_units.some((u) => typeof u !== "string" || !/^[A-Za-z0-9_.-]+$/.test(u) || u === "." || u === ".." || u.includes("FILL:")))) bad("E_LOOP_CONFIG", "an h2h runner's heldout_units must be distinct safe unit ids with no FILL: placeholder");
  }
  const arms = Array.isArray(c.arms) ? c.arms : [];
  const unknown = arms.filter((a) => !(ARM_ROLES as readonly string[]).includes(a));
  if (unknown.length || new Set(arms).size !== arms.length || !arms.includes("candidate") || !arms.includes("best")) bad("E_LOOP_CONFIG", "arms names candidate, best and none, each once" + (unknown.length ? "; unknown: " + unknown.join(", ") : ""));
  if (!arms.includes("none")) bad("E_LOOP_NO_NONE_ARM", "the loop has no none arm; every head-to-head scores a no-gstack arm on the same model, tasks and harness (R44)");
  if (!c.exposure || (c.exposure.kind !== "opened" && c.exposure.kind !== "transcript-regex" && c.exposure.kind !== "harness") || (c.exposure.kind !== "harness" && !c.exposure.procedure_pattern) || !(c.exposure.min_rate > 0 && c.exposure.min_rate <= 1) || (c.exposure.kind === "transcript-regex" && !c.exposure.open_pattern)) {
    bad("E_LOOP_NO_EXPOSURE", "the loop has no exposure detector: name one (opened or transcript-regex with a procedure_pattern, or harness) and a min_rate in (0, 1], so a try reports whether the model used the skill and ran its procedure");
  } else if (c.exposure.kind === "harness" && c.runner?.kind === "review-units") {
    bad("E_LOOP_NO_EXPOSURE", "the harness detector reads the runner's own open and procedure signals; a review-units loop names opened or transcript-regex");
  } else if (c.exposure.kind !== "harness" && c.runner?.kind === "l1") {
    bad("E_LOOP_NO_EXPOSURE", "the L1 runner keeps no transcript for a procedure_pattern to match; an l1 loop names the harness detector");
  } else if (c.exposure.kind !== "harness") {
    for (const p of [c.exposure.procedure_pattern, c.exposure.kind === "transcript-regex" ? c.exposure.open_pattern : ""].filter(Boolean)) {
      try {
        new RegExp(p);
      } catch {
        bad("E_LOOP_NO_EXPOSURE", "exposure pattern " + JSON.stringify(p) + " is not a regular expression");
      }
    }
  }
  const dev = c.dev_slice;
  const held = c.heldout_slice;
  const devOk = Array.isArray(dev?.tasks) && Array.isArray(dev?.task_digests) && dev.tasks.length >= 2 && dev.tasks.length === dev.task_digests.length && new Set(dev.tasks).size === dev.tasks.length && dev.task_digests.every((d) => SHA256.test(d)) && new Set(dev.task_digests).size === dev.task_digests.length;
  const heldOk = Array.isArray(held?.task_digests) && held.task_digests.length > 0 && held.tasks === held.task_digests.length && held.task_digests.every((d) => SHA256.test(d)) && new Set(held.task_digests).size === held.task_digests.length;
  if (!devOk) bad("E_LOOP_CONFIG", "dev_slice needs at least 2 distinct task ids and one distinct sha256 per task");
  if (!heldOk) bad("E_LOOP_CONFIG", "heldout_slice needs its task count and one distinct sha256 per task; compare never opens the tasks");
  if (devOk && heldOk) {
    const shared = dev.task_digests.filter((d) => held.task_digests.includes(d));
    if (shared.length) bad("E_LOOP_SLICE_OVERLAP", shared.length + " task digest(s) are in both the dev and the held-out slice, so the held-out confirmation would not be held out: " + shared.slice(0, 3).join(", "));
  }
  if (c.grader?.kind === "command") {
    if (!c.grader.id || !Array.isArray(c.grader.argv) || !c.grader.argv.length || !SHA256.test(c.grader.sha256 ?? "")) bad("E_LOOP_CONFIG", "a command grader needs an id, argv and its code's sha256");
  } else if (c.grader?.kind !== "native" || !c.grader.id) bad("E_LOOP_CONFIG", "grader.kind must be native or command, with an id");
  if (!Number.isSafeInteger(c.trials_per_task) || c.trials_per_task < 1) bad("E_LOOP_CONFIG", "trials_per_task must be a whole number of at least 1");
  if (!positive(c.session_allowance_usd) || !positive(c.smoke_session_usd)) bad("E_LOOP_CONFIG", "session_allowance_usd and smoke_session_usd must be positive dollars");
  if (!c.ledger || !ITEM_NAME.test(c.ledger.item ?? "")) bad("E_LOOP_CONFIG", "ledger.item must name the loop's approved line item");
  if (!c.approval?.words || !c.approval.by || !c.approval.source) bad("E_LOOP_CONFIG", "approval needs the owner's words, who said them and where");
  const d = c.decision;
  if (!d || !positive(d.min_effect) || !positive(d.sd_conservative) || (d.keep !== "per-model" && d.keep !== "joint")) bad("E_LOOP_CONFIG", "decision needs min_effect and sd_conservative above 0 and keep per-model or joint, frozen at open");
  if (c.baseline_seeding !== undefined && c.baseline_seeding !== "combined" && c.baseline_seeding !== "per-arm") bad("E_LOOP_CONFIG", "baseline_seeding must be \"combined\" or \"per-arm\", not " + JSON.stringify(c.baseline_seeding));
  if (c.execution_order !== undefined && c.execution_order !== "sequential" && c.execution_order !== "interleaved") bad("E_LOOP_CONFIG", "execution_order must be \"sequential\" or \"interleaved\", not " + JSON.stringify(c.execution_order));
  const modelCount = Array.isArray(c.models) && c.models.length > 0 ? c.models.length : 1;
  const maxTryUsd = MAX_TRY_USD * modelCount;
  if (!positive(c.per_try_cap_usd) || c.per_try_cap_usd > maxTryUsd) bad("E_LOOP_TRY_CAP", "per_try_cap_usd must be above $0 and at most $" + maxTryUsd + " ($" + MAX_TRY_USD + "/model across " + modelCount + " model(s), R112), not " + c.per_try_cap_usd);
  if (!positive(c.try_hours) || c.try_hours > MAX_TRY_HOURS) bad("E_LOOP_TRY_CAP", "try_hours must be above 0 and at most " + MAX_TRY_HOURS + " (a quick look takes at most one day), not " + c.try_hours);
  if (problems.length) return { problems, frozen: null };

  const n = trySessions(c);
  const allow = micros(c.session_allowance_usd);
  const expectedSession = micros(c.smoke_session_usd);
  const smoke = n.smoke * allow;
  const cap = micros(c.per_try_cap_usd);
  const hostCounts = new Map<string, number>();
  for (const m of c.models) hostCounts.set(m.host, (hostCounts.get(m.host) ?? 0) + 1);
  const bucketModelCounts = [...hostCounts.values()].flatMap((count) => {
    const share = Math.floor((cap * count) / modelCount);
    return count > 1 && share > micros(MAX_TRY_USD) ? Array.from({ length: count }, () => 1) : [count];
  });
  const bucketCount = bucketModelCounts.length;
  const vmPerBucket = c.runner.kind === "l1"
    ? l1VmMicros(c.runner, c.try_hours)
    : c.runner.kind === "h2h" && c.runner.execution === "ubicloud"
      ? l1VmMicros({ vm_usd_per_hour: c.runner.vm_usd_per_hour!, vm_reserve_hours: c.runner.vm_reserve_hours! }, c.try_hours)
      : 0;
  const stepVm = bucketCount * vmPerBucket;
  const interleavedGridStepsPerBucket = c.execution_order === "interleaved" ? c.dev_slice.tasks.length : 1;
  const vm = (1 + interleavedGridStepsPerBucket) * stepVm;
  const bucketCapOf = (mCount: number) => (bucketCount === 1 ? cap : Math.floor((cap * mCount) / modelCount));
  if (c.smoke_session_usd > c.session_allowance_usd) bad("E_LOOP_TRY_CAP", "a session measured at $" + c.smoke_session_usd + " does not fit the $" + c.session_allowance_usd + " session allowance; raise the allowance or trim the task");
  if (c.runner.kind === "h2h" && c.runner.per_session_cap_usd !== undefined && c.runner.per_session_cap_usd > c.session_allowance_usd) bad("E_LOOP_TRY_CAP", "runner.per_session_cap_usd ($" + c.runner.per_session_cap_usd + ") exceeds session_allowance_usd ($" + c.session_allowance_usd + ")");
  const smokeStep = smoke + stepVm;
  const smokeArmsPerModel = c.arms.filter((a) => a !== "none").length;
  const tasksPerArm = c.dev_slice.tasks.length * c.trials_per_task;
  const reviewArmsPerRound = c.runner.kind === "review-units" && c.baseline_seeding !== "per-arm" ? c.arms.length : 1;
  const minRoundViolation = bucketModelCounts.find((mCount) => {
    const minRound = (c.runner.kind === "review-units" ? reviewArmsPerRound : mCount) * allow + vmPerBucket;
    return minRound > bucketCapOf(mCount);
  });
  const minRoundExceeded = minRoundViolation !== undefined
    ? { need: (c.runner.kind === "review-units" ? reviewArmsPerRound : minRoundViolation) * allow + vmPerBucket, share: bucketCapOf(minRoundViolation) }
    : null;
  let worst: number;
  let seedingWorst: number | undefined;
  let seedingExpected: number | undefined;
  if (c.baseline_seeding === "per-arm") {
    const steadyArmCount = c.execution_order === "interleaved" ? 2 : 1;
    const steadySmokeSessions = c.models.length * steadyArmCount;
    const steadySmoke = steadySmokeSessions * allow + stepVm;
    const armGridSessions = c.models.length * tasksPerArm;
    const steadyGridSessions = armGridSessions * steadyArmCount;
    const armGrid = armGridSessions * allow + stepVm;
    const steadyGrid = steadyGridSessions * allow + interleavedGridStepsPerBucket * stepVm;
    const steadyExpected = (steadySmokeSessions + steadyGridSessions) * expectedSession + vm;
    const armExpected = armGridSessions * expectedSession + stepVm;
    const steadyHeadroomViolation = c.runner.kind === "review-units"
      ? bucketModelCounts.map((mCount) => {
          const bSmoke = mCount * steadyArmCount;
          const bGrid = mCount * steadyArmCount * tasksPerArm;
          const need = (bSmoke + Math.max(0, bGrid - steadyArmCount)) * expectedSession + steadyArmCount * allow + (1 + interleavedGridStepsPerBucket) * vmPerBucket;
          return { need, share: bucketCapOf(mCount) };
        }).find((x) => x.need > x.share) ?? null
      : null;
    const armHeadroomViolation = c.runner.kind === "review-units"
      ? bucketModelCounts.map((mCount) => {
          const bGrid = mCount * tasksPerArm;
          const need = Math.max(0, bGrid - 1) * expectedSession + allow + vmPerBucket;
          return { need, share: bucketCapOf(mCount) };
        }).find((x) => x.need > x.share) ?? null
      : null;
    const steadyWorst = Math.min(steadySmoke + steadyGrid, cap);
    worst = Math.max(steadyWorst, Math.min(smokeStep, cap));
    const seedingStepsVm = (1 + c.arms.length) * stepVm;
    seedingWorst = smokeStep + c.arms.length * Math.min(armGrid, cap);
    seedingExpected = (n.smoke + n.grid) * expectedSession + seedingStepsVm;
    if (smokeStep > cap) bad("E_LOOP_TRY_CAP", "the uncached smoke step's worst case is $" + (smokeStep / 1e6).toFixed(2) + " (" + n.smoke + " smoke sessions at the $" + c.session_allowance_usd + " allowance" + (stepVm ? ", and $" + (stepVm / 1e6).toFixed(2) + " of VM hours" : "") + "), above the $" + c.per_try_cap_usd + " try cap");
    else if (steadySmoke + interleavedGridStepsPerBucket * stepVm > cap) bad("E_LOOP_TRY_CAP", "a steady-state smoke plus grid VM overhead is $" + ((steadySmoke + interleavedGridStepsPerBucket * stepVm) / 1e6).toFixed(2) + ", above the $" + c.per_try_cap_usd + " try cap");
    else if (minRoundExceeded) bad("E_LOOP_TRY_CAP", "a single full-allowance grid round plus VM overhead is $" + (minRoundExceeded.need / 1e6).toFixed(2) + ", above its $" + (minRoundExceeded.share / 1e6).toFixed(2) + " cap share");
    else if (steadyExpected > cap) bad("E_LOOP_TRY_CAP", "a steady-state try's expected spend is $" + (steadyExpected / 1e6).toFixed(2) + " (" + steadySmokeSessions + " smoke and " + steadyGridSessions + " grid sessions at $" + c.smoke_session_usd + " expected" + (vm ? ", and $" + (vm / 1e6).toFixed(2) + " of VM hours" : "") + "), above the $" + c.per_try_cap_usd + " try cap; trim tasks, trials or models");
    else if (steadyHeadroomViolation) bad("E_LOOP_TRY_CAP", "a steady-state try's smoke plus prior expected grid spend and final round headroom is $" + (steadyHeadroomViolation.need / 1e6).toFixed(2) + ", above its $" + (steadyHeadroomViolation.share / 1e6).toFixed(2) + " cap share; lower session_allowance_usd, raise per_try_cap_usd, or trim tasks");
    else if (armExpected > cap) bad("E_LOOP_TRY_CAP", "one baseline arm's expected spend is $" + (armExpected / 1e6).toFixed(2) + " (" + armGridSessions + " sessions at $" + c.smoke_session_usd + " expected" + (stepVm ? ", and $" + (stepVm / 1e6).toFixed(2) + " of VM hours" : "") + "), above the $" + c.per_try_cap_usd + " try cap");
    else if (armHeadroomViolation) bad("E_LOOP_TRY_CAP", "one baseline arm's prior expected spend plus final round headroom is $" + (armHeadroomViolation.need / 1e6).toFixed(2) + ", above its $" + (armHeadroomViolation.share / 1e6).toFixed(2) + " cap share; lower session_allowance_usd, raise per_try_cap_usd, or trim tasks");
  } else {
    const rawWorst = smoke + n.grid * allow + vm;
    const expected = (n.smoke + n.grid) * expectedSession + vm;
    const reviewHeadroomViolation = c.runner.kind === "review-units"
      ? bucketModelCounts.map((mCount) => {
          const bSmoke = mCount * smokeArmsPerModel;
          const bGrid = mCount * c.arms.length * tasksPerArm;
          const need = (bSmoke + Math.max(0, bGrid - reviewArmsPerRound)) * expectedSession + reviewArmsPerRound * allow + (1 + interleavedGridStepsPerBucket) * vmPerBucket;
          return { need, share: bucketCapOf(mCount) };
        }).find((x) => x.need > x.share) ?? null
      : null;
    worst = Math.min(rawWorst, cap);
    if (smokeStep > cap) bad("E_LOOP_TRY_CAP", "the smoke step's worst case is $" + (smokeStep / 1e6).toFixed(2) + " (" + n.smoke + " smoke sessions at the $" + c.session_allowance_usd + " allowance" + (stepVm ? ", and $" + (stepVm / 1e6).toFixed(2) + " of VM hours" : "") + "), above the $" + c.per_try_cap_usd + " try cap");
    else if (smokeStep + interleavedGridStepsPerBucket * stepVm > cap) bad("E_LOOP_TRY_CAP", "the smoke step plus grid VM overhead is $" + ((smokeStep + interleavedGridStepsPerBucket * stepVm) / 1e6).toFixed(2) + ", above the $" + c.per_try_cap_usd + " try cap");
    else if (minRoundExceeded) bad("E_LOOP_TRY_CAP", "a single full-allowance grid round plus VM overhead is $" + (minRoundExceeded.need / 1e6).toFixed(2) + ", above its $" + (minRoundExceeded.share / 1e6).toFixed(2) + " cap share");
    else if (expected > cap) bad("E_LOOP_TRY_CAP", "one try's expected spend is $" + (expected / 1e6).toFixed(2) + " (" + n.smoke + " smoke and " + n.grid + " grid sessions at $" + c.smoke_session_usd + " expected" + (vm ? ", and $" + (vm / 1e6).toFixed(2) + " of VM hours" : "") + "), above the $" + c.per_try_cap_usd + " try cap; trim tasks, trials or models");
    else if (reviewHeadroomViolation) bad("E_LOOP_TRY_CAP", "one try's smoke plus prior expected grid spend and final round headroom is $" + (reviewHeadroomViolation.need / 1e6).toFixed(2) + ", above its $" + (reviewHeadroomViolation.share / 1e6).toFixed(2) + " cap share; lower session_allowance_usd, raise per_try_cap_usd, or trim tasks");
  }
  const mdd = minimumDetectable(dev.tasks.length, d.sd_conservative, DEFAULT_DESIGN);
  if (mdd > d.min_effect) bad("E_LOOP_MDD", "one try on " + dev.tasks.length + " tasks at SD " + d.sd_conservative + " detects " + mdd.toFixed(3) + " at best, more than the " + d.min_effect + " effect that would change the decision; add dev tasks or trials, or this loop can only chase noise");
  const frozen: Frozen = {
    config_sha256: sha(canonical(c)),
    dev_slice_digest: sliceDigest(dev.task_digests),
    heldout_slice_digest: sliceDigest(held.task_digests),
    design: DEFAULT_DESIGN,
    min_effect: d.min_effect,
    sd_conservative: d.sd_conservative,
    mdd,
    smoke_micros: smoke,
    smoke_expected_micros: n.smoke * micros(c.smoke_session_usd),
    try_worst_micros: worst,
    ...(c.baseline_seeding === "per-arm" ? { baseline_seeding: "per-arm" as const, seeding_worst_micros: seedingWorst, seeding_expected_micros: seedingExpected } : {}),
    ...(c.execution_order === "interleaved" ? { execution_order: "interleaved" as const } : {}),
    keep: d.keep,
  };
  return { problems, frozen: problems.length ? null : frozen };
}
