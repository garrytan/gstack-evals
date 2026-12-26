#!/usr/bin/env bun
// Runs one benchmark task in a container without keys or a route to the internet, then grades it with the benchmark's own scripts.
//   bun run.ts up    --root DIR                                       networks and the two proxies (needs ANTHROPIC_API_KEY)
//   bun run.ts build --root DIR --task T                              build or pull the task's image
//   bun run.ts go    --root DIR --task T --with nothing|reference|claude [--id ID] [--judges | --validate-only] [--offline] [--home TAR] [--prompt-file F] [--prefix TEXT] [--effort E]
//   bun run.ts clean --root DIR --task T                              drop later history from an image that is already built
//   bun run.ts contain --root DIR --task T                            show what a task container can and can't reach
//   bun run.ts down
// DIR holds ssb/ (the pinned checkout), mrb/ (the pinned dataset), tools/claude (the Claude Code binary), logs/ and runs/.
// A run is saved in DIR/runs/<id>/, and a run that is already there is never repeated.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MERGEREADY, REPO_HOSTS, SENIOR } from "./pins.ts";
import { mergeReady, seniorGrade } from "./score.ts";

const PROXY_IMAGE = "node:24-slim";
const JUDGE_IMAGE = "python:3.13";

export interface Task { bench: "senior" | "mergeready"; name: string; dir: string; image: string; repo: string; cpus: number; memory: string; agentSeconds: number; verifierSeconds: number; user: string; env: Record<string, string> }

export function loadTask(root: string, name: string): Task {
  const senior = !name.includes("--");
  const dir = join(root, senior ? "ssb" : "mrb", "tasks", name);
  const t = Bun.TOML.parse(readFileSync(join(dir, "task.toml"), "utf8")) as any;
  const e = t.environment;
  const env: Record<string, string> = {};
  if (senior) env.REPO_NAME = t.verifier.env.REPO_NAME;
  return {
    bench: senior ? "senior" : "mergeready", name, dir, env,
    image: senior ? `ssb-${name}` : e.docker_image,
    repo: senior ? `/repo/${t.verifier.env.REPO_NAME}` : t.metadata.relai.coding.workspace,
    cpus: e.cpus, memory: e.memory ? e.memory.toLowerCase() : `${e.memory_mb}m`,
    agentSeconds: t.agent.timeout_sec, verifierSeconds: t.verifier.timeout_sec, user: t.agent.user ?? "root",
  };
}

async function sh(args: string[], o: { seconds?: number; stdin?: string; stdout?: string; stderr?: string } = {}): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(args, { stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]), stdout: o.stdout ? Bun.file(o.stdout) : "pipe", stderr: o.stderr ? Bun.file(o.stderr) : "pipe" });
  let late = false;
  const timer = o.seconds ? setTimeout(() => { late = true; p.kill("SIGKILL"); }, o.seconds * 1000) : undefined;
  const [a, b] = await Promise.all([o.stdout ? "" : new Response(p.stdout as ReadableStream).text(), o.stderr ? "" : new Response(p.stderr as ReadableStream).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  return { code: late ? 124 : code, out: a + b };
}
async function must(args: string[], o: Parameters<typeof sh>[1] = {}): Promise<string> {
  const r = await sh(args, o);
  if (r.code) throw new Error(`${args.slice(0, 4).join(" ")} failed (${r.code}): ${r.out.slice(-400)}`);
  return r.out;
}

async function up(root: string): Promise<void> {
  mkdirSync(join(root, "logs"), { recursive: true });
  const bundle = join(root, "proxy.mjs"), built = await Bun.build({ entrypoints: [join(import.meta.dir, "proxy.ts")], target: "node" });
  await Bun.write(bundle, built.outputs[0]!);
  for (const n of ["pc-agent", "pc-grade"]) if ((await sh(["docker", "network", "inspect", n])).code) await must(["docker", "network", "create", "--internal", n]);
  // A certificate authority of our own. Its key stays here; a container trusts it only once its attempt is over.
  const ca = join(root, "ca");
  if (!existsSync(join(ca, "leaf.pem"))) {
    mkdirSync(ca, { recursive: true });
    writeFileSync(join(ca, "ext"), `subjectAltName=${REPO_HOSTS.map(h => `DNS:${h}`).join(",")}\nbasicConstraints=CA:FALSE\n`);
    await must(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "90", "-subj", "/CN=public-coding grading", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", join(ca, "ca.key"), "-out", join(ca, "ca.pem")]);
    await must(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=github.com", "-keyout", join(ca, "leaf.key"), "-out", join(ca, "leaf.csr")]);
    await must(["openssl", "x509", "-req", "-in", join(ca, "leaf.csr"), "-CA", join(ca, "ca.pem"), "-CAkey", join(ca, "ca.key"), "-CAcreateserial", "-days", "90", "-extfile", join(ca, "ext"), "-out", join(ca, "leaf.pem")]);
  }
  const start = async (name: string, role: string, nets: string[], extra: string[]) => {
    await sh(["docker", "rm", "-f", `pc-${name}`]);
    await must(["docker", "run", "-d", "--restart", "unless-stopped", "--name", `pc-${name}`, "-v", `${bundle}:/proxy.mjs:ro`, "-v", `${join(root, "logs")}:/log`, "-e", `ROLE=${role}`, ...extra, PROXY_IMAGE, "node", "/proxy.mjs"]);
    for (const n of nets) await must(["docker", "network", "connect", "--alias", name, n, `pc-${name}`]);
  };
  await start("model", "model", ["pc-agent", "pc-grade"], ["-e", "ANTHROPIC_API_KEY", "-e", "SESSION_LIMIT_USD"]);
  await start("packages", "packages", ["pc-grade"], ["-v", `${ca}:/ca:ro`]);
}

export const claudeArgs = (effort?: string): string[] => ["--model", "claude-opus-5-6", ...(effort ? ["--effort", effort] : []), "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--disallowedTools", "WebSearch", "WebFetch"];

/** Runs MergeReady-Bench's own judge script on a saved run, in a container of its own. The script names Anthropic's address, so only that line is pointed at the proxy. */
async function judgeMergeReady(root: string, t: Task, out: string, session: string): Promise<number | null> {
  const trial = join(out, "trial");
  rmSync(trial, { recursive: true, force: true });
  mkdirSync(trial, { recursive: true });
  cpSync(join(out, "logs", "verifier"), join(trial, "verifier"), { recursive: true });
  writeFileSync(join(trial, "result.json"), JSON.stringify({ trial_name: t.name, task_id: { path: `/mrb/tasks/${t.name}` } }));
  const script = `cp -r /mrb/judge /tmp/judge && sed -i 's#https://api.anthropic.com/v1/messages#http://model:8080/s/${session}/anthropic/v1/messages#' /tmp/judge/bin/judge.py && python3 /tmp/judge/bin/judge.py /trial; chown -R ${process.getuid!()} /trial`;
  await sh(["docker", "run", "--rm", "--network", "pc-agent", "-v", `${join(root, "mrb")}:/mrb:ro`, "-v", `${trial}:/trial`, "-e", "ANTHROPIC_API_KEY=none", JUDGE_IMAGE, "bash", "-c", script], { seconds: 1800, stdout: join(out, "judge.out"), stderr: join(out, "judge.err") });
  const f = join(trial, "judges", "code-review.json");
  const r = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
  return r && !("error" in r) ? r.score : null;
}

interface Go { with: "nothing" | "reference" | "claude" | "saved"; id: string; from?: string; judges: boolean; validateOnly?: boolean; offline: boolean; home?: string; prompt?: string; prefix?: string; effort?: string }

const saved = (id: string): string => `pc-attempt:${id.toLowerCase()}`;

export async function go(root: string, t: Task, o: Go): Promise<object> {
  const out = join(root, "runs", o.id);
  if (existsSync(join(out, "result.json"))) return JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const c = `pc-run-${o.id}`.toLowerCase(), agentSession = `a-${o.id}`, gradeSession = `g-${o.id}`;
  for (const s of [agentSession, gradeSession]) { const f = join(root, "logs", `${s}.jsonl`); if (existsSync(f)) renameSync(f, `${f}.void${Date.now()}`); }
  const inside = (cmd: string, opt: { user?: string; env?: Record<string, string>; seconds?: number; stdout?: string; stderr?: string; cwd?: string } = {}) =>
    sh(["docker", "exec", "-u", opt.user ?? "root", "-w", opt.cwd ?? t.repo, ...Object.entries({ ...t.env, ...opt.env }).flatMap(([k, v]) => ["-e", `${k}=${v}`]), c, "bash", "-c", cmd], opt);
  await sh(["docker", "rm", "-f", c]);
  const times: Record<string, number> = {};
  const clock = async <T>(name: string, f: () => Promise<T>): Promise<T> => { const s = Date.now(); try { return await f(); } finally { times[name] = Math.round((Date.now() - s) / 1000); } };
  try {
    await must(["docker", "run", "-d", "--init", "--name", c, "--network", "pc-agent", "--cpus", String(t.cpus), "--memory", t.memory, ...(o.with === "claude" ? ["-v", `${join(root, "tools")}:/opt/pc-tools:ro`] : []), "--entrypoint", "sleep", o.with === "saved" ? saved(o.from!) : t.image, "86400"]);
    await inside("mkdir -p /logs/agent /logs/verifier /logs/artifacts && chmod 777 /logs/agent /logs/artifacts", { cwd: "/" });
    let agentCode = 0;
    if (o.with === "reference") await clock("agent", async () => {
      await must(["docker", "cp", join(t.dir, "solution"), `${c}:/solution`]);
      const r = await inside("bash /solution/solve.sh; code=$?; rm -rf /solution; exit $code", { seconds: 600 });
      if (r.code) throw new Error(`the reference patch did not apply: ${r.out.slice(-400)}`);
    });
    if (o.with === "claude") await clock("agent", async () => {
      const home = t.user === "root" ? "/root" : `/home/${t.user}`;
      if (o.home) { await must(["docker", "cp", o.home, `${c}:/tmp/pc-home.tar`]); await must(["docker", "exec", "-u", t.user, c, "tar", "xf", "/tmp/pc-home.tar", "-C", home]); await must(["docker", "exec", "-u", "root", c, "rm", "/tmp/pc-home.tar"]); }
      const prompt = (o.prefix ?? "") + (o.prompt ?? readFileSync(join(t.dir, "instruction.md"), "utf8"));
      await must(["docker", "exec", "-i", "-u", "root", c, "sh", "-c", "cat > /logs/agent/prompt.txt"], { stdin: prompt });
      const r = await inside(`export PATH="$PATH:/opt/pc-tools"; claude -p ${claudeArgs(o.effort).join(" ")} < /logs/agent/prompt.txt`, {
        user: t.user, seconds: t.agentSeconds, stdout: join(out, "stream.jsonl"), stderr: join(out, "agent.err"),
        env: { HOME: home, IS_SANDBOX: "1", ANTHROPIC_BASE_URL: `http://model:8080/s/${agentSession}/anthropic`, ANTHROPIC_API_KEY: "none", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
      });
      agentCode = r.code;
      // A grader can break and give no result. The finished attempt is kept, so it can be graded again without paying for it twice.
      await must(["docker", "commit", c, saved(o.id)]);
    });
    const bundle = "/etc/ssl/certs/ca-certificates.crt", trust = Object.fromEntries(["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "GIT_SSL_CAINFO", "CURL_CA_BUNDLE", "CARGO_HTTP_CAINFO", "NODE_EXTRA_CA_CERTS"].map((k) => [k, bundle]));
    const proxy = "http://packages:3128", bypass = "localhost,127.0.0.1,0.0.0.0,::1,model";
    const env: Record<string, string> = {
      ...(o.offline ? {} : { ...(t.bench === "senior" ? trust : {}), HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: bypass, no_proxy: bypass }),
      ...(o.judges ? { ANTHROPIC_API_KEY: "none", ANTHROPIC_BASE_URL: `http://model:8080/s/${gradeSession}/anthropic`, ANTHROPIC_API_BASE: `http://model:8080/s/${gradeSession}/anthropic`, LITELLM_LOCAL_MODEL_COST_MAP: "True" } : {}),
    };
    await must(["docker", "cp", join(t.dir, "tests"), `${c}:/tests`]);
    // Test setups compile with one job per core of the host, which the task's own limit can't hold.
    if (t.bench === "senior") await must(["docker", "update", "--memory", GRADING_MEMORY, "--memory-swap", GRADING_MEMORY, c]);
    // The copy keeps our user id, which can be the agent's inside, and a Hugging Face download drops the execute bit.
    await must(["docker", "exec", "-u", "root", c, "sh", "-c", "chown -R root:root /tests && find /tests -name '*.sh' -exec chmod 755 {} +"]);
    // For checking a task only: the model that writes tests for feature tasks runs, the reviewers of the code don't.
    if (o.validateOnly) await must(["docker", "exec", "-u", "root", c, "sh", "-c", "echo 'raise SystemExit(0)' > /tests/run_judge.py"]);
    if (!o.offline || t.bench === "senior") await must(["docker", "network", "connect", "pc-grade", c]);
    if (t.bench === "senior") {
      await must(["docker", "cp", join(root, "ca", "ca.pem"), `${c}:/tmp/ca.pem`]);
      await must(["docker", "exec", "-u", "root", c, "sh", "-c", `mkdir -p /etc/ssl/certs && cat /tmp/ca.pem >> ${bundle} && git config --system url.https://github.com/.insteadOf git+ssh://git@github.com/ && git config --system --add url.https://github.com/.insteadOf ssh://git@github.com/`]);
      // test.sh installs its own Python packages and carries on if a download breaks, which costs the whole result. So they go in first, with retries.
      const r = await inside("sed -n \"/<<'REQS'/,/^REQS/p\" /tests/test.sh | grep '[=>]=' > /tmp/reqs.txt; p=$(readlink -f $(which python3)); for i in 1 2 3 4; do $p -m pip install --break-system-packages -q -r /tmp/reqs.txt || $p -m pip install -q -r /tmp/reqs.txt && exit 0; sleep 5; done; exit 1", { cwd: "/", env: { HTTPS_PROXY: proxy }, seconds: 900 });
      if (r.code) throw new Error(`could not install the graders' packages: ${r.out.slice(-300)}`);
      // Without a network the rest shows whether the project's tests need anything the image lacks.
      if (o.offline) await must(["docker", "network", "disconnect", "pc-grade", c]);
    }
    // An attempt that fails a written test can't be solved, so the paid graders behind the tests stop right there.
    let done = false, stopped = false;
    const watch = o.judges && t.bench === "senior" ? (async () => {
      while (!done) {
        await Bun.sleep(2000);
        const r = await sh(["docker", "exec", c, "cat", "/logs/verifier/verifier_results.json"]);
        try { const v = JSON.parse(r.out); if (v.total > 0 && v.passed < v.total) { stopped = true; await sh(["docker", "exec", "-u", "root", c, "sh", "-c", "for p in /proc/[0-9]*; do case $(tr '\\0' ' ' < $p/cmdline) in *'/tests/'*) kill -9 ${p#/proc/};; esac; done"]); return; } } catch {}
      }
    })() : null;
    const g = await clock("grade", () => inside("bash /tests/test.sh", { cwd: t.bench === "senior" ? "/" : t.repo, env, seconds: t.verifierSeconds * 2, stdout: join(out, "grade.out"), stderr: join(out, "grade.err") }));
    done = true;
    await watch;
    await must(["docker", "cp", `${c}:/logs/.`, join(out, "logs")]);
    const spent = (s: string) => { const f = join(root, "logs", `${s}.jsonl`); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").reduce((n, l) => n + (JSON.parse(l).usd ?? 0), 0) : 0; };
    const v = join(out, "logs", "verifier"), read = (f: string) => existsSync(join(v, f)) ? JSON.parse(readFileSync(join(v, f), "utf8")) : null;
    const grade = t.bench === "senior" ? seniorGrade(read("reward_details.json"), read("verifier_results.json"), existsSync(join(t.dir, "tests/validate/validation_spec.toml"))) : mergeReady(read("reward.json"), o.judges && read("reward.json") ? await clock("judge", () => judgeMergeReady(root, t, out, gradeSession)) : null);
    const result = { id: o.id, task: t.name, with: o.with, judges: o.judges, offline: o.offline, effort: o.effort ?? null, agent_code: agentCode, grade_code: g.code, stopped_early: stopped, seconds: times, usd: { agent: spent(agentSession), graders: spent(gradeSession) }, grade };
    writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 1) + "\n");
    return result;
  } finally {
    await sh(["docker", "rm", "-f", "-v", c]);
  }
}

const GRADING_MEMORY = "32g";

const PROBE = `
for u in https://github.com https://codeload.github.com https://raw.githubusercontent.com https://api.github.com https://gitlab.com https://huggingface.co https://registry.npmjs.org https://pypi.org https://proxy.golang.org https://crates.io https://hex.pm https://example.com https://1.1.1.1 https://140.82.121.4; do
  for p in "" "http://packages:3128"; do
    if command -v curl >/dev/null; then code=$(https_proxy=$p curl -s -k -o /dev/null -m 8 -w '%{http_code}' $u); else code=$(https_proxy=$p python3 -c "import urllib.request as r,sys
try: print(r.urlopen('$u',timeout=8).status)
except Exception as e: print(getattr(e,'code',0))"); fi
    echo "$u \${p:+through the package proxy }$code"
  done
done
git ls-remote https://github.com/git/git HEAD 2>&1 | tail -1 | cut -c1-120
env | grep -icE 'sk-ant|api_key=.{20}' || true`;

/** Some images keep a branch with later history, the real fix included. This drops every commit the agent's checkout doesn't build on. */
async function build(t: Task): Promise<void> {
  await must(t.bench === "senior" ? ["docker", "build", "-q", "-t", t.image, join(t.dir, "environment")] : ["docker", "pull", "-q", t.image]);
  if (t.bench === "senior") await clean(t);
}

export async function clean(t: Task): Promise<void> {
  const git = `git -c safe.directory='*' -C ${t.repo}`, later = `${git} rev-list --all --not HEAD --count`;
  const n = (await must(["docker", "run", "--rm", "--network", "none", "--entrypoint", "sh", t.image, "-c", later])).trim();
  if (n === "0") return;
  const drop = `b=$(${git} branch --show-current); ${git} checkout -q --detach && ${git} for-each-ref --format='%(refname)' | while read r; do ${git} update-ref -d "$r"; done; ${git} checkout -q -b "\${b:-main}" && ${git} reflog expire --expire=now --all && ${git} gc -q --prune=now && test "$(${later})" = 0`;
  await must(["docker", "build", "-q", "-t", t.image, "-"], { stdin: `FROM ${t.image}\nUSER root\nRUN ${drop}\n` });
  console.log(`${t.name}: removed ${n} later commits`);
}

async function contain(root: string, t: Task): Promise<void> {
  for (const nets of [["pc-agent"], ["pc-agent", "pc-grade"]]) {
    const c = "pc-contain";
    await sh(["docker", "rm", "-f", c]);
    await must(["docker", "run", "-d", "--name", c, "--network", nets[0]!, "--entrypoint", "sleep", t.image, "600"]);
    for (const n of nets.slice(1)) await must(["docker", "network", "connect", n, c]);
    console.log(`== ${nets.length === 1 ? "while the agent works" : "while it is graded"}`);
    console.log((await sh(["docker", "exec", "-u", "root", c, "bash", "-c", PROBE], { seconds: 400 })).out.trim());
    await sh(["docker", "rm", "-f", c]);
  }
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (n: string) => { const i = rest.indexOf(`--${n}`); return i < 0 ? undefined : rest[i + 1]; };
  const has = (n: string) => rest.includes(`--${n}`);
  const root = resolve(arg("root") ?? ".");
  if (cmd === "up") await up(root);
  else if (cmd === "down") { for (const c of ["pc-model", "pc-packages"]) await sh(["docker", "rm", "-f", c]); for (const n of ["pc-agent", "pc-grade"]) await sh(["docker", "network", "rm", n]); }
  else {
    const t = loadTask(root, arg("task")!);
    if (cmd === "build") await build(t);
    else if (cmd === "clean") await clean(t);
    else if (cmd === "contain") await contain(root, t);
    else if (cmd === "go") {
      const w = arg("with") as Go["with"], f = arg("prompt-file");
      if (!["nothing", "reference", "claude", "saved"].includes(w) || (w === "saved") !== has("from")) throw new Error("--with nothing|reference|claude, or --with saved --from ID");
      const r = await go(root, t, { with: w, from: arg("from"), id: arg("id") ?? `${t.name}.${w}${has("judges") ? ".judged" : has("validate-only") ? ".validated" : ""}${has("offline") ? ".offline" : ""}`, judges: has("judges") || has("validate-only"), validateOnly: has("validate-only"), offline: has("offline"), home: arg("home"), prompt: f ? readFileSync(f, "utf8") : undefined, prefix: arg("prefix"), effort: arg("effort") });
      console.log(JSON.stringify(r));
    } else { console.error(`usage: run.ts up|build|go|contain|down (${SENIOR.id}, ${MERGEREADY.id})`); process.exit(2); }
  }
}
