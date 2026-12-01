import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../../../src/cli.ts";
import { buildTrialImage, stateRoot } from "../../../src/trial/image.ts";
import { sourceRepo } from "./helpers.ts";
import { removeTree } from "../../../src/trial/cleanup.ts";
import { main } from "../../../src/trial/review/cli.ts";
import { collect } from "../../cli/helpers.ts";
import { armRef, codexArmsText } from "../../../lanes/codex-hooks/c/pins.ts";

const PSTACK = "pstack=cursor/plugins@c742dd61706fbacc1b95f1a20b7b988cf096ce6c:harness/pstack/claude-code";
const GSTACK = "gstack=garrytan/gstack@53522b1bbc60b3dc820842371f80ebc9db7911ec";
const base = (out: string) => ["--suite", "gsta167-14pr", "--units", "3593", "3596", "--models", "claude-opus-5-5", "--out", out, "--source", "garrytan/gstack=/nowhere"];

describe("review-units arguments (keyless)", () => {
  // Value: protects=the command refuses what it cannot do with E_USAGE before building or spending, and --dry-run prints the plan and writes nothing; fails_when=a run starts without a line item or a source, arms with different told skills are refused, or the dry run writes; why_new=GEVA-70 build step 2 (thin CLI); seam=main; no_claim=the Docker rig, which its own tier covers
  test("refusals and the dry run", async () => {
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    expect((await run([])).err).toMatch(/^E_USAGE review-units: needs --suite/);
    expect((await run([...base(out), "--arms", "none", "--bogus"])).err).toMatch(/^E_USAGE .*unknown argument/);
    expect((await run(["--suite", "gsta167-14pr", "--units", "3593", "--models", "claude-opus-5-5", "--out", out, "--arms", "none"])).err).toMatch(/^E_USAGE .*no --source for garrytan\/gstack/);
    expect((await run([...base(out), "--arms", "none", "placebo"])).err).toMatch(/^E_USAGE .*--arms takes none/);
    writeFileSync(out + "-prefix.txt", "/other:review Run the full procedure.");
    expect((await run([...base(out), "--arms", "none", GSTACK, "--told-prefix", "gstack=" + out + "-prefix.txt", "--dry-run"])).err).toMatch(/^E_USAGE .*--told-prefix gstack opens with \/other:review, but the arm's told command opens with \/review/);
    expect((await run([...base(out), "--arms", GSTACK.replace(/^gstack/, "g".repeat(30)), "--dry-run"])).err).toMatch(/^E_USAGE .*arm id "g{30}-opus"/);
    const policy = await Bun.file(new URL("../../../policy/models.json", import.meta.url)).json();
    policy.models["vendor-b/particle-1"] = policy.models["particle-ai/particle-1"];
    await Bun.write(out + "-policy.json", JSON.stringify(policy));
    expect((await run(["--suite", "gsta167-14pr", "--units", "3593", "--models", "particle-ai/particle-1", "vendor-b/particle-1", "--out", out, "--source", "garrytan/gstack=/nowhere", "--arms", "none", "--policy", out + "-policy.json", "--dry-run"])).err).toMatch(/^E_USAGE .*arm id "none-particle-1" names both none on particle-ai\/particle-1 and none on vendor-b\/particle-1/);
    const mixed = await run([...base(out), "--arms", GSTACK, PSTACK, "--dry-run"]);
    expect(mixed.code).toBe(0);
    expect(mixed.out).toContain("/review");
    expect(mixed.out).toContain("/pstack:interrogate");
    expect((await run([...base(out), "--arms", "none", "--models", "gpt-6.1-sol"])).err).toMatch(/no Claude Code route/);
    expect((await run([...base(out), "--arms", "none"])).err).toMatch(/^E_USAGE .*--item.*--spend-cap/);
    const dry = await run([...base(out), "--arms", "none", GSTACK, "--passes", "2", "--dry-run", "--spend-cap", "100"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("sessions 8");
    expect(dry.out).toContain("task gstack-3593-89156431  base branch main");
    expect(dry.out).toContain('gstack (told gstack, "/review")');
    expect(dry.out).toContain("spend cap $100.00");
    expect(existsSync(out)).toBe(false);
    removeTree(join(out, ".."));
  });

  // Value: protects=R56-1 at the command: a gstack arm's prefix may open with /ship and the dry run shows that told command, while a prefix that opens with no command the arm declares (another gstack skill, another stack's command, /ship on pstack) and any prefix on the none arm are still refused before anything is built; fails_when=the /ship prefix is refused, or the check lets an undeclared command through; why_new=GEVA-195's finding at 176fdc7 (GST-1021); seam=main's --told-prefix check; no_claim=the install target and the session, which told-identity.test.ts covers
  test("a gstack arm's told prefix may open with /ship, and only with a command the arm declares", async () => {
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    const file = (name: string, text: string) => {
      writeFileSync(out + "-" + name, text);
      return out + "-" + name;
    };
    const ship = "/ship Run only the review panel and stop before any fix.";
    const dry = await run([...base(out), "--arms", "none", GSTACK.replace(/^gstack/, "ship-panel"), "--told-prefix", "ship-panel=" + file("ship.txt", ship + "\n"), "--dry-run"]);
    expect([dry.code, dry.err]).toEqual([0, ""]);
    expect(dry.out).toContain("arms: none (told none), ship-panel (told gstack, " + JSON.stringify(ship) + ")");
    for (const [arm, spec, text, opens] of [["gstack", GSTACK, "/investigate Look hard.", "/review or /ship"], ["gstack", GSTACK, "/pstack:interrogate Look hard.", "/review or /ship"], ["pstack", PSTACK, "/ship Look hard.", "/pstack:interrogate"]] as const) {
      const r = await run([...base(out), "--arms", spec, "--told-prefix", arm + "=" + file(arm + ".txt", text), "--dry-run"]);
      expect([r.code, r.err.split("\n")[0]]).toEqual([2, "E_USAGE review-units: --told-prefix " + arm + " opens with " + text.split(" ")[0] + ", but the arm's told command opens with " + opens]);
    }
    const none = await run([...base(out), "--arms", "none", "--told-prefix", "none=" + file("none.txt", ship), "--dry-run"]);
    expect([none.code, none.err.split("\n")[0]]).toEqual([2, "E_USAGE review-units: arm none runs no told command, so it takes no --told-prefix"]);
    expect(existsSync(out)).toBe(false);
    removeTree(join(out, ".."));
  });

  // Value: protects=a code arm's told prefix with a control character (CR from a CRLF file, tab, BOM) is refused with the character named, as plan prefixes are, while a plain prefix still runs; fails_when=a stray CR or BOM reaches the told line, or a plain prefix is refused; why_new=GEVA-197 /ship pass 1 (adversarial-native#6); seam=main's --told-prefix check through prefixControlProblem; no_claim=plan prefixes, which plan-told.test.ts covers
  test("a code arm's told prefix with a control character is refused and names it", async () => {
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    const file = (name: string, text: string) => {
      writeFileSync(out + "-" + name, text);
      return out + "-" + name;
    };
    for (const [name, text, why] of [["crlf", "/ship Look hard.\r\n", "a carriage return (U+000D) at character 17"], ["tab", "/review\tLook hard.", "a tab (U+0009) at character 8"], ["bom", "\ufeff/review Look hard.", "a byte order mark (U+FEFF) at character 1"], ["nul", "/review Look\u0000 hard.", "a control character (U+0000) at character 13"]] as const) {
      const r = await run([...base(out), "--arms", GSTACK, "--told-prefix", "gstack=" + file(name + ".txt", text), "--dry-run"]);
      expect([r.code, r.err.split("\n")[0]]).toEqual([2, "E_USAGE review-units: --told-prefix gstack: the prefix must be one line of plain text, but it has " + why]);
    }
    expect((await run([...base(out), "--arms", GSTACK, "--told-prefix", "gstack=" + file("plain.txt", "/ship Look hard.\n"), "--dry-run"])).code).toBe(0);
    expect(existsSync(out)).toBe(false);
    removeTree(join(out, ".."));
  });

  // Value: protects=--render on code units takes only a gstack arm told /review, since the install checks a render's start line only in the review and investigate skills, so a /ship arm's render would go unchecked; fails_when=a /ship arm takes --render, or a /review arm (default or prefixed) is refused it; why_new=GEVA-197 /ship pass 1 (adversarial-native#2, Captain GSTA-2 2026-11-02); seam=main's --render check; no_claim=the install's own check in src/arms/install.ts
  test("--render on code units takes only an arm told /review", async () => {
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    const file = (name: string, text: string) => {
      writeFileSync(out + "-" + name, text);
      return out + "-" + name;
    };
    const ship = await run([...base(out), "--arms", GSTACK, "--told-prefix", "gstack=" + file("ship.txt", "/ship Run only the review panel."), "--render", "gstack=unattended", "--dry-run"]);
    expect([ship.code, ship.err.split("\n")[0]]).toEqual([2, "E_USAGE review-units: --render names arm gstack, whose told prefix opens with /ship; the install checks a render's start line only in the review and investigate skills, so --render takes only an arm told /review"]);
    expect((await run([...base(out), "--arms", GSTACK, "--render", "gstack=unattended", "--dry-run"])).code).toBe(0);
    expect((await run([...base(out), "--arms", GSTACK, "--told-prefix", "gstack=" + file("review.txt", "/review Look hard."), "--render", "gstack=unattended", "--dry-run"])).code).toBe(0);
    expect(existsSync(out)).toBe(false);
    removeTree(join(out, ".."));
  });

  // Value: protects=a resume that gives other run settings than the run recorded is refused before anything runs, and run.json keeps the settings its sessions used; fails_when=a mismatched resume overwrites run.json or proceeds; why_new=Capy review of #119 (a rejected resume rewrote max_turns and session_kind); seam=main's resume check; no_claim=the Docker rig
  test("a resume with other run settings is refused and leaves run.json as it was", async () => {
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    mkdirSync(out, { recursive: true });
    const recorded = JSON.stringify({ run_id: "review-units-prior", max_turns: 80, session_kind: "unattended" }, null, 2) + "\n";
    writeFileSync(join(out, "run.json"), recorded);
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main([...base(out), "--arms", "none", "--resume", "--dry-run", "--spend-cap", "100", ...argv], io, {});
      return { code, ...io.text() };
    };
    try {
      const changed = await run([]);
      expect(changed.code).toBe(2);
      expect(changed.err).toMatch(/^E_CACHE_STALE review-units: run review-units-prior ran with max turns 80 and session kind unattended, and this resume gives 60 and not set/);
      expect(readFileSync(join(out, "run.json"), "utf8")).toBe(recorded);
      expect((await run(["--max-turns", "80", "--session-kind", "unattended"])).code).toBe(0);
      writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "review-units-old" }) + "\n");
      expect((await run([])).code).toBe(0);
      expect((await run(["--max-turns", "80"])).err).toMatch(/^E_CACHE_STALE review-units: run review-units-old ran with max turns 60 and session kind not set/);
      const waited = JSON.stringify({ run_id: "review-units-waited", max_turns: 60, session_kind: null, background_wait_s: 600 }) + "\n";
      writeFileSync(join(out, "run.json"), waited);
      const other = await run([]);
      expect([other.code, other.err]).toEqual([2, expect.stringMatching(/^E_CACHE_STALE review-units: run review-units-waited ran with max turns 60 and session kind not set; background wait 600 s, and this resume gives 60 and not set; 3600 s/)]);
      expect(readFileSync(join(out, "run.json"), "utf8")).toBe(waited);
      const same = await run(["--background-wait", "600"]);
      expect([same.code, same.out.includes("background wait 600 s: ")]).toEqual([0, true]);
      for (const bad of ["0", "1.5", "soon"]) expect((await run(["--background-wait", bad])).err).toContain("--background-wait must be whole seconds, at least 1");
    } finally {
      removeTree(join(out, ".."));
    }
  });
});

describe.skipIf(process.env.GSTACK_EVALS_DOCKER !== "1")("review-units startup (Docker tier, GSTACK_EVALS_DOCKER=1)", () => {
  // Value: protects=a run on a fresh --out prepares its unit (repo, tree and offline check in containers), writes the rig's fixtures and reaches the ledger lease, which refuses an item with no approval before any spend, under the ledger's own reason code, and --resume on that out dir keeps the run id in <out>/run.json; fails_when=startup dies on a missing directory (E_INTERNAL ENOENT), anything before the lease fails, a ledger refusal prints as E_INTERNAL, or --resume mints a new run id; why_new=Capy review of #93 (a fresh run threw ENOENT writing <out>/fixtures/tasks.json; after the main merge, a resume minted a new run id, so the item's binding and the crashed run's install holds named another run); seam=main's non-dry path through unit preparation into dockerRig; no_claim=a session, which needs an approved line item
  test("a fresh run reaches the lease", async () => {
    const built = buildTrialImage({ state: stateRoot() });
    if (!built.ok) throw new Error(built.message);
    const s = sourceRepo();
    const root = mkdtempSync(join(REPO_ROOT, ".review-units-start-"));
    const suite = JSON.parse(readFileSync(join(REPO_ROOT, "lanes", "review-noloss", "suites", "gsta167-14pr.json"), "utf8"));
    const unit = { id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base, cluster: "garrytan/gstack#7", group: null, blockers: [{ ...suite.units[0].blockers[0], paths: ["src/a.ts"], file: "src/a.ts", line: 1 }] };
    writeFileSync(join(root, "suite.json"), JSON.stringify({ ...suite, id: "synthetic-start", units: [unit], ineligible: [], excluded: [], frozen_bars: [] }));
    const out = join(root, "out");
    const io = collect();
    const env = process.env.XDG_STATE_HOME ? { XDG_STATE_HOME: process.env.XDG_STATE_HOME } : {};
    const argv = ["--suite", join(root, "suite.json"), "--units", "all", "--arms", "none", "--models", "claude-opus-5-5", "--out", out, "--source", "garrytan/gstack=" + s.root, "--install", "garrytan/gstack=true", "--test", "garrytan/gstack=true", "--item", "review-units-start", "--spend-cap", "1", "--ledger", join(root, "ledger.sqlite"), "--record", join(root, "record")];
    const code = await main(argv, io, env);
    const { err } = io.text();
    try {
      expect(err).not.toContain("ENOENT");
      expect(err).not.toMatch(/E_INTERNAL|E_UNIT_/);
      expect(existsSync(join(out, "fixtures", "tasks.json"))).toBe(true);
      expect(existsSync(join(out, "units", "gstack-7-" + s.head.slice(0, 8), "unit.json"))).toBe(true);
      expect(code).toBe(2);
      expect(err).toMatch(/^E_LEDGER_MISSING review-units: no approved cap is on record for line item review-units-start/);
      const runId = (JSON.parse(readFileSync(join(out, "run.json"), "utf8")) as { run_id: string }).run_id;
      expect((JSON.parse(readFileSync(join(out, "run.json"), "utf8")) as { background_wait_s: number }).background_wait_s).toBe(3600);
      const again = collect();
      expect(await main([...argv, "--resume"], again, env)).toBe(2);
      expect(again.text().err).toMatch(/^E_LEDGER_MISSING review-units: /);
      expect((JSON.parse(readFileSync(join(out, "run.json"), "utf8")) as { run_id: string }).run_id).toBe(runId);
    } finally {
      removeTree(root);
    }
  }, 600_000);
});

describe("review-units R2 settings (keyless)", () => {
  // Value: protects=the R2 build's run settings at the command: --allowance and --reader-map print in the dry run with the cap-stop line, a map pinned to another gstack commit or an unreadable map is refused before anything is built, and --resume refuses a run whose run.json holds another allowance or map (E_CACHE_STALE); fails_when=a gstack arm runs under another commit's map, a resume silently changes the allowance or the map, or the dry run hides the cap-stop rule; why_new=R2 build (GEVA-122); seam=main's argument checks and run.json reader
  test("allowance and reader map: dry run, refusals and resume", async () => {
    const MAP = join(REPO_ROOT, "src", "trial", "review", "reader-maps", "gstack-77fe28c39796.json");
    const PINNED = "gstack-full=garrytan/gstack@77fe28c39796cf5573e3d0836b83b2ee436a8f12";
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    const dry = await run([...base(out), "--arms", PINNED, "--reader-map", MAP, "--max-turns", "200", "--allowance", "40", "--cap-stops", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("cap stops: a code session the turn cap or the allowance ends is recorded as turn_cap or allowance_stop and scored on the findings it wrote before the stop");
    expect(dry.out).toContain("reader map " + MAP + " (sha256 ");
    expect(dry.out).toContain("worst case at the allowance: $80.00");
    expect((await run([...base(out), "--arms", PINNED, "--dry-run"])).out).not.toContain("cap stops");
    expect((await run([...base(out), "--arms", PINNED, "--max-turns", "200", "--allowance", "40", "--dry-run"])).out).not.toContain("cap stops");
    expect((await run([...base(out), "--arms", GSTACK, "--reader-map", MAP, "--dry-run"])).err).toMatch(/^E_USAGE .*is pinned to garrytan\/gstack@77fe28c39796cf5573e3d0836b83b2ee436a8f12, and arm gstack runs garrytan\/gstack@53522b1bbc60b3dc820842371f80ebc9db7911ec/);
    expect((await run([...base(out), "--arms", "none", "--reader-map", out + "-missing.json", "--dry-run"])).err).toMatch(/^E_USAGE .*--reader-map .*-missing\.json: /);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "review-units-r2", max_turns: 200, session_kind: null, allowance_usd: 40 }));
    const other = await run([...base(out), "--arms", "none", "--max-turns", "200", "--allowance", "15", "--resume", "--dry-run"]);
    expect([other.code, other.err.split("\n")[0]]).toEqual([2, "E_CACHE_STALE review-units: run review-units-r2 ran with max turns 200, session kind not set, allowance $40 and reader map none, and this resume gives 200, not set, $15 and none"]);
    expect((await run([...base(out), "--arms", "none", "--max-turns", "200", "--allowance", "40", "--reader-map", MAP, "--resume", "--dry-run"])).code).toBe(2);
    expect((await run([...base(out), "--arms", "none", "--max-turns", "200", "--allowance", "40", "--resume", "--dry-run"])).code).toBe(0);
    removeTree(dirname(out));
  });

  // Value: protects=--reader-map runs only where every gstack arm is told /review, since the map names /review's readers and cost.tsv would misname a /ship arm's; fails_when=a /ship arm runs under a reader map, or a /review arm (default or prefixed) is refused one; why_new=GEVA-197 /ship pass 1 (adversarial-native#3, Captain GSTA-2 2026-11-02); seam=main's --reader-map check; no_claim=a /ship reader map, which does not exist
  test("--reader-map is refused when a gstack arm is told anything but /review", async () => {
    const MAP = join(REPO_ROOT, "src", "trial", "review", "reader-maps", "gstack-77fe28c39796.json");
    const PINNED = "gstack-full=garrytan/gstack@77fe28c39796cf5573e3d0836b83b2ee436a8f12";
    const out = join(mkdtempSync(join(REPO_ROOT, ".review-units-cli-")), "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    writeFileSync(out + "-ship.txt", "/ship Run only the review panel.");
    writeFileSync(out + "-review.txt", "/review Look hard.");
    const ship = await run([...base(out), "--arms", PINNED, "--told-prefix", "gstack-full=" + out + "-ship.txt", "--reader-map", MAP, "--dry-run"]);
    expect([ship.code, ship.err.split("\n")[0]]).toEqual([2, "E_USAGE review-units: --reader-map " + MAP + " names /review's readers, and arm gstack-full's told prefix opens with /ship, so cost.tsv would misname its readers; leave out --reader-map for that arm's run"]);
    expect((await run([...base(out), "--arms", PINNED, "--told-prefix", "gstack-full=" + out + "-review.txt", "--reader-map", MAP, "--dry-run"])).code).toBe(0);
    expect((await run([...base(out), "--arms", PINNED, "--told-prefix", "gstack-full=" + out + "-ship.txt", "--dry-run"])).code).toBe(0);
    expect(existsSync(out)).toBe(false);
    removeTree(dirname(out));
  });
});

describe("review-units --host codex (keyless)", () => {
  // Value: protects=--host codex takes each arm's effort, hook trust, settings, gstack config, switches, installer and $skill prompt prefix from the codex-arms file and shows them in the dry run, and refuses a run with no codex-arms file, a codex-arms file that names another arm or leaves one out, a gstack arm with no $skill prefix, a bare arm with one, a Claude-only flag, a model with no Codex route, and --upstream while a provider key is set; fails_when=a Codex run starts without its arm settings, a keyless upstream runs beside a real key, or the Claude-only flags pass silently; why_new=GEVA-562 part C (review-units was fixed to host claude); seam=main's --host and --codex-arms handling, parseCodexArms; no_claim=the Docker rig, which the end-to-end check covers
  test("refusals and the dry run", async () => {
    const dir = mkdtempSync(join(REPO_ROOT, ".review-units-cli-"));
    const out = join(dir, "out");
    const run = async (argv: string[], env: Record<string, string> = {}) => {
      const io = collect();
      const code = await main(argv, io, env);
      return { code, ...io.text() };
    };
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    };
    const arms = file("arms.json", codexArmsText(["c-on", "c-none"]));
    const base = ["--suite", "gsta167-14pr", "--units", "3593", "--models", "gpt-6.1-sol", "--out", out, "--source", "garrytan/gstack=/nowhere", "--host", "codex", "--arms", armRef("c-on"), armRef("c-none")];
    const dry = await run([...base, "--codex-arms", arms, "--dry-run", "--spend-cap", "10"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("host codex: every session runs /opt/codex-0.170.0/bin/codex; codex arms sha256 ");
    expect(dry.out).toContain('c-on: effort low, hook trust on, settings {"features.sleep_tool":false}, gstack config {}, switches skill_routing,skill_contracts,destructive_guard, install "PATH=/opt/codex-0.170.0/bin:$PATH ./setup --host codex --no-browser -q"');
    expect(dry.out).toContain("c-none: effort low, hook trust off");
    expect(dry.out).toContain('c-on (told gstack, "$review Report findings only;');
    expect(dry.out).toContain("c-none (told none)");
    expect(existsSync(out)).toBe(false);
    expect((await run([...base, "--dry-run"])).err).toMatch(/^E_USAGE review-units: --host codex needs --codex-arms <file>/);
    expect((await run([...base, "--codex-arms", file("one.json", codexArmsText(["c-on"])), "--dry-run"])).err).toMatch(/^E_USAGE.*has no entry for arm c-none/);
    expect((await run([...base, "--codex-arms", file("three.json", codexArmsText(["c-on", "c-none", "c-off"])), "--dry-run"])).err).toMatch(/^E_USAGE.*names arms the run does not: c-off/);
    const noPrefix = JSON.parse(codexArmsText(["c-on", "c-none"]));
    noPrefix.arms["c-on"].told_prefix = null;
    expect((await run([...base, "--codex-arms", file("np.json", JSON.stringify(noPrefix)), "--dry-run"])).err).toMatch(/^E_USAGE.*c-on/);
    const barePrefix = JSON.parse(codexArmsText(["c-on", "c-none"]));
    barePrefix.arms["c-none"].told_prefix = "$review look";
    expect((await run([...base, "--codex-arms", file("bp.json", JSON.stringify(barePrefix)), "--dry-run"])).err).toMatch(/^E_USAGE.*c-none/);
    expect((await run([...base, "--codex-arms", arms, "--told-prefix", "c-on=" + arms, "--dry-run"])).err).toMatch(/^E_USAGE review-units: --told-prefix run on host claude only/);
    expect((await run([...base, "--codex-arms", arms, "--cap-stops", "--dry-run"])).err).toMatch(/^E_USAGE.*--cap-stops/);
    expect((await run([...base.map((a) => (a === "gpt-6.1-sol" ? "claude-opus-5-5" : a)), "--codex-arms", arms, "--dry-run"])).err).toMatch(/no Codex route/);
    expect((await run([...base, "--codex-arms", arms, "--upstream", "http://127.0.0.1:1", "--dry-run"], { OPENAI_API_KEY: "set" })).err).toMatch(/^E_USAGE review-units: --upstream is for keyless checks, and a provider key is set/);
    expect((await run([...base, "--codex-arms", arms, "--upstream", "http://127.0.0.1:1", "--dry-run"])).code).toBe(0);
    removeTree(dir);
  });

  // Value: protects=a keyless check's cells never count as results: a resume that adds or drops --upstream is refused before anything runs, and run.json stays as it was; fails_when=a real run resumes over a stub run's cells, or a stub check over a real run's; why_new=#400's second-model review found the resume check left --upstream out.
  test("a resume that adds or drops --upstream is refused and leaves run.json as it was", async () => {
    const dir = mkdtempSync(join(REPO_ROOT, ".review-units-cli-"));
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    const text = codexArmsText(["c-on", "c-none"]);
    writeFileSync(join(dir, "arms.json"), text);
    const sha = createHash("sha256").update(text).digest("hex");
    const stub = ["--upstream", "http://127.0.0.1:1"];
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(["--suite", "gsta167-14pr", "--units", "3593", "--models", "gpt-6.1-sol", "--out", out, "--source", "garrytan/gstack=/nowhere", "--host", "codex", "--arms", armRef("c-on"), armRef("c-none"), "--codex-arms", join(dir, "arms.json"), "--resume", "--dry-run", "--spend-cap", "10", ...argv], io, {});
      return { code, ...io.text() };
    };
    try {
      const cases = [
        [{ upstream: "keyless" }, [], "ran keyless against --upstream, and this resume gives no --upstream", stub],
        [{}, stub, "ran against the providers, and this resume gives --upstream", []],
      ] as const;
      for (const [was, flags, why, same] of cases) {
        const recorded = JSON.stringify({ run_id: "review-units-prior", host: "codex", codex_arms_sha256: sha, ...was }) + "\n";
        writeFileSync(join(out, "run.json"), recorded);
        const r = await run([...flags]);
        expect([r.code, r.err.split("\n")[0]]).toEqual([2, "E_CACHE_STALE review-units: run review-units-prior " + why + "; a keyless check's cells never count as results"]);
        expect(readFileSync(join(out, "run.json"), "utf8")).toBe(recorded);
        expect((await run([...same])).code).toBe(0);
      }
    } finally {
      removeTree(dir);
    }
  });

  test("--no-voice and --allow-coverage-gaps: dry run, refusals, and resume check (GST-4361)", async () => {
    const dir = mkdtempSync(join(REPO_ROOT, ".review-units-cli-"));
    const out = join(dir, "out");
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await main(argv, io, {});
      return { code, ...io.text() };
    };
    const base = ["--suite", "gsta167-14pr", "--units", "3596", "--arms", "none", "--models", "claude-opus-5-5", "--source", "garrytan/gstack=/nowhere", "--out", out, "--dry-run", "--spend-cap", "10"];
    try {
      const dry = await run([...base, "--no-voice", "--allow-coverage-gaps", "--no-retain-trees", "--queue-reservations"]);
      expect(dry.code).toBe(0);
      expect(dry.out).toContain("voice: off (--no-voice)");
      expect(dry.out).toContain("coverage gaps: kept in arm.json without stopping the run (--allow-coverage-gaps)");
      expect(dry.out).toContain("unit trees: not retained under <state>/retained/trees (--no-retain-trees)");
      expect(dry.out).toContain("reservation queue: on (--queue-reservations)");
      const codexArmsFile = join(dir, "arms.json");
      writeFileSync(codexArmsFile, codexArmsText(["c-on", "c-none"]));
      expect((await run(["--suite", "gsta167-14pr", "--units", "3596", "--models", "gpt-6.1-sol", "--out", out, "--source", "garrytan/gstack=/nowhere", "--host", "codex", "--arms", armRef("c-on"), armRef("c-none"), "--codex-arms", codexArmsFile, "--no-voice", "--dry-run"])).err).toMatch(/^E_USAGE.*--no-voice.*claude only/);
      const planSuite = join(dir, "plan-suite.json");
      writeFileSync(planSuite, JSON.stringify({ schema_version: 1, id: "plan-tmp", title: "tmp", kind: "plan", development_only: true, purpose: "test", sealed: false, catalogs: ["lanes/review-replay/catalog/public"], sources: [], prereg_freezes: [], judging_rule: "rule", shelf_life: { rule: "none", released: null }, groups: {}, units: [{ id: "garrytan/gstack#1@" + "a".repeat(12), repo: "garrytan/gstack", pr: 1, head: "a".repeat(40), base: "b".repeat(40), cluster: "garrytan/gstack#1", group: null, blockers: [{ id: "B1", case: "c1", paths: ["plan.md"], file: "plan.md", line: 1, location: "added", counts: "blocking" }] }], ineligible: [], excluded: [], frozen_bars: [] }));
      expect((await run(["--suite", planSuite, "--plan", "ceo", "--units", "all", "--arms", "none", "--models", "claude-opus-5-5", "--source", "garrytan/gstack=/nowhere", "--out", out, "--allow-coverage-gaps", "--dry-run"])).err).toMatch(/^E_USAGE.*--allow-coverage-gaps runs on code units, not with --plan/);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "review-units-prior", voice: false }) + "\n");
      const mismatch = await run([...base, "--resume"]);
      expect(mismatch.code).toBe(2);
      expect(mismatch.err).toMatch(/^E_CACHE_STALE .*voice off.*gives on/);
      const match = await run([...base, "--resume", "--no-voice"]);
      expect(match.code).toBe(0);
      const qMismatchAdd = await run([...base, "--resume", "--no-voice", "--queue-reservations"]);
      expect(qMismatchAdd.code).toBe(2);
      expect(qMismatchAdd.err).toMatch(/^E_CACHE_STALE .*reservation queue off.*gives on/);
      writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "review-units-prior", voice: false, queue_reservations: true }) + "\n");
      const qMismatchDrop = await run([...base, "--resume", "--no-voice"]);
      expect(qMismatchDrop.code).toBe(2);
      expect(qMismatchDrop.err).toMatch(/^E_CACHE_STALE .*reservation queue on.*gives off/);
      const qMatch = await run([...base, "--resume", "--no-voice", "--queue-reservations"]);
      expect(qMatch.code).toBe(0);

      // --strip-arm-bundles: accepted on dry-run, refused with --render, and checked on --resume.
      const stripDry = await run([...base, "--strip-arm-bundles"]);
      expect(stripDry.code).toBe(0);
      expect(stripDry.out).toContain("--strip-arm-bundles");
      const withGstack = base.map((a) => (a === "none" ? a : a));
      const armsIdx = withGstack.indexOf("--arms");
      const gstackBase = [...withGstack.slice(0, armsIdx + 2), "gstack=garrytan/gstack@" + "a".repeat(40), ...withGstack.slice(armsIdx + 2)];
      const stripRender = await run([...gstackBase, "--strip-arm-bundles", "--render", "gstack=unattended"]);
      expect(stripRender.code).toBe(2);
      expect(stripRender.err).toMatch(/^E_USAGE .*--strip-arm-bundles cannot be combined with --render/);
      writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "review-units-prior", voice: false }) + "\n");
      const stripMismatchAdd = await run([...base, "--resume", "--no-voice", "--strip-arm-bundles"]);
      expect(stripMismatchAdd.code).toBe(2);
      expect(stripMismatchAdd.err).toMatch(/^E_CACHE_STALE .*arm bundle stripping off.*gives on/);
      writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "review-units-prior", voice: false, strip_arm_bundles: true }) + "\n");
      const stripMismatchDrop = await run([...base, "--resume", "--no-voice"]);
      expect(stripMismatchDrop.code).toBe(2);
      expect(stripMismatchDrop.err).toMatch(/^E_CACHE_STALE .*arm bundle stripping on.*gives off/);
      const stripMatch = await run([...base, "--resume", "--no-voice", "--strip-arm-bundles"]);
      expect(stripMatch.code).toBe(0);
    } finally {
      removeTree(dir);
    }
  });
});
