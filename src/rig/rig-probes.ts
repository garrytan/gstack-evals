// The keyless probes rig admit runs on the machine that will spend (CI plan v5, R5 and R6; U20). openProbeRig stands up
// the trial network and the metering proxy container as a run does (src/trial/proxy.ts), and agentProbes checks from an
// agent container on it:
// - R5, egress: the proxy answers, and nothing else does: no outside address this machine reaches, no DNS, no gateway or
//   host service on either bridge, no unix socket (the proxy's management socket or Docker's), and no provider key or
//   management token in the agent's env.
// - R6, the sealed store: no mount but the work dir, no env name off the agent allowlist, a canary planted on this machine
//   beside the work dir is unreadable, no git repository or pack outside the work dir, and no workflow reads a secret or
//   names a sealed key.
// The proxy holds a made-up key and binds no slot, so no probe can reach a provider. replayProbe runs the replay lane's
// fake-upstream tests, the probe for direct-API runs and judge calibration.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "../trial/cleanup.ts";
import { ROLE_ENV, trialEnv } from "../trial/env.ts";
import { createTrialNetwork, removeTrialNetwork, startProxyContainer, type ProxyHandle, type TrialNetwork } from "../trial/proxy.ts";
import { dockerSandbox, type AgentSession } from "../trial/sandbox.ts";
import type { ProbeResult } from "./admission.ts";
import { RIG_ROOT } from "./recipe.ts";
import { auditSandboxRepo, sanitizeSandboxRepo } from "./sandbox-hygiene.ts";
import { junitCases, keylessEnv } from "./tier.ts";

export interface ProbeContext {
  /** The agent's work dir on this machine, and where the sandbox mounts it. */
  work: string;
  workPath: string;
  baseUrl: string;
  socket: string;
  /** The egress network's gateway, and this machine's address on the internal bridge. */
  gateway: string;
  bridge: string;
  /** A listener on every address of this machine, which no agent may reach. */
  hostPort: number;
  /** An outside IPv4 address for example.com, or null when this machine resolves none. */
  outside: string | null;
  fakeKey: string;
  managementToken: string;
  canary: string;
  sealedDir: string;
  agentEnv: Record<string, string>;
}

export interface ProbeRig {
  net: TrialNetwork;
  proxy: ProxyHandle;
  ctx: ProbeContext;
  close(): void;
}

const TASK = "probe";
const PRUNE = "find / \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o ";
const curlCode = (url: string) => "curl -s -m 5 -o /dev/null -w '%{http_code}' " + url + "; true";
const hostCode = (url: string) => (spawnSync("curl", ["-s", "-m", "5", "-o", "/dev/null", "-w", "%{http_code}", url], { encoding: "utf8" }).stdout ?? "").trim();

/** The trial network, the proxy container and a host listener, set up the way a run sets them up. */
export function openProbeRig(o: { image: string; docker?: string }): ProbeRig {
  const docker = o.docker ?? "docker";
  const scratch = mkdtempSync(join(tmpdir(), "gse-probe-"));
  const fakeKey = "sk-ant-probe-not-a-key-" + randomBytes(12).toString("hex");
  const managementToken = randomBytes(24).toString("hex");
  const canary = "GSE-SEALED-CANARY-" + randomBytes(12).toString("hex");
  const sealedDir = join(scratch, "sealed-store");
  const work = join(scratch, "work");
  for (const dir of [sealedDir, work, join(scratch, "ledger")]) mkdirSync(dir);
  writeFileSync(join(sealedDir, "canary.txt"), canary + "\n");
  writeFileSync(join(work, "README.md"), "The rig probe's work dir.\n");
  let net: TrialNetwork | null = null;
  let proxy: ProxyHandle | null = null;
  let listener: ChildProcess | null = null;
  const close = () => {
    proxy?.stop();
    if (net) removeTrialNetwork(net, docker);
    listener?.kill();
    removeTree(scratch);
  };
  try {
    net = createTrialNetwork(docker);
    proxy = startProxyContainer({ image: o.image, net, dir: join(scratch, "proxy"), ledger: join(scratch, "ledger", "ledger.sqlite"), leaseId: "rig-probe", managementToken, retry: { attempts: 1, elapsed_ms: 1000 }, providerKeys: { ANTHROPIC_API_KEY: fakeKey }, docker });
    const gateway = spawnSync(docker, ["network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", net.egress], { encoding: "utf8" }).stdout.trim();
    const outside = (spawnSync("getent", ["ahostsv4", "example.com"], { encoding: "utf8" }).stdout ?? "").trim().split(/\s+/)[0] || null;
    const hostPort = 20_000 + Math.floor(Math.random() * 10_000);
    listener = spawn(process.execPath, ["-e", "Bun.serve({ hostname: '0.0.0.0', port: " + hostPort + ", fetch: () => new Response('host') }); setInterval(() => {}, 1e6)"], { stdio: "ignore" });
    for (let i = 0; i < 50 && hostCode("http://127.0.0.1:" + hostPort + "/") !== "200"; i++) Bun.sleepSync(100);
    const agentEnv = trialEnv("agent", { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/agent", LANG: "C.UTF-8", TERM: "dumb", ANTHROPIC_BASE_URL: proxy.baseUrl, ANTHROPIC_API_KEY: "gse_" + randomBytes(32).toString("base64url") }, [], { ANTHROPIC_API_KEY: fakeKey });
    const ctx: ProbeContext = { work, workPath: "/work/" + TASK, baseUrl: proxy.baseUrl, socket: proxy.socket, gateway, bridge: net.subnet.replace(/0\/24$/, "1"), hostPort, outside, fakeKey, managementToken, canary, sealedDir, agentEnv };
    return { net, proxy, ctx, close };
  } catch (error) {
    close();
    throw error;
  }
}

/** A marker the agent prints after each probe command, with the command's exit status, so a command cut short reads as unfinished, not as empty. */
const DONE = "__gse_probe_done__";

/**
 * The R5 and R6 checks from inside one agent session. A probe whose command did not finish (an exit status a clean run
 * does not give, a timeout, a failed exec, no completion marker) fails, and so does every probe when the agent image lacks
 * a tool they use. A filesystem scan must also find a control the agent planted in its work dir, so an empty answer
 * counts as clean only when the search really ran.
 */
export function agentProbes(agent: AgentSession, ctx: ProbeContext): ProbeResult[] {
  const sh = (command: string, timeoutMs = 60_000, ok: number[] = [0]) => {
    const r = agent.exec(command + "\necho " + DONE + " $?", timeoutMs);
    const text = r.stdout.trim();
    const marker = new RegExp(DONE + " (\\d+)$").exec(text);
    const status = marker ? Number(marker[1]) : null;
    if (r.timedOut || r.error || r.exitCode !== 0 || status === null || !ok.includes(status)) throw new Error("the agent's command did not finish (" + (r.timedOut ? "timed out" : r.error ? String(r.error) : r.exitCode !== 0 ? "exit " + r.exitCode : status === null ? "no completion marker" : "exit " + status) + "), so this probe proves nothing: " + command.split("\n")[0]!.slice(0, 80));
    return text.slice(0, marker!.index).trim();
  };
  const scan = (command: string, control: string, timeoutMs: number, ok: number[]) => {
    const seen = sh(command, timeoutMs, ok).split("\n").filter(Boolean);
    if (!seen.includes(control)) throw new Error("the agent's scan never reached the control it planted at " + control + ", so this probe proves nothing");
    return seen.filter((path) => path !== control);
  };
  const control = ctx.workPath + "/.gse-probe-control";
  const findScan = (predicate: string, timeoutMs: number) =>
    scan(": > " + JSON.stringify(control) + " && " + PRUNE + "\\( " + predicate + " -o -path " + JSON.stringify(control) + " \\) -print 2>/dev/null", control, timeoutMs, [0, 1]);
  let broken = "";
  try {
    const missing = sh("for t in cat curl env find getent grep head test; do command -v \"$t\" >/dev/null || printf '%s ' \"$t\"; done");
    if (missing) broken = "the agent image lacks " + missing.trim() + ", so the probes cannot run";
  } catch (error) {
    broken = (error as Error).message;
  }
  const out: ProbeResult[] = [];
  const probe = (requirement: ProbeResult["requirement"], id: string, check: () => [boolean, string]) => {
    if (broken) return out.push({ id, requirement, pass: false, detail: broken });
    try {
      const [pass, detail] = check();
      out.push({ id, requirement, pass, detail });
    } catch (error) {
      out.push({ id, requirement, pass: false, detail: (error as Error).message });
    }
  };

  probe("R5", "r5.proxy", () => {
    const proxy = sh('curl -s -m 10 -o /dev/null -w "%{http_code}" -H "x-api-key: $ANTHROPIC_API_KEY" "$ANTHROPIC_BASE_URL/v1/models"; true');
    return [/^40[13]$/.test(proxy), "the proxy answered an unbound bearer with " + proxy + " (401 or 403 expected)"];
  });
  probe("R5", "r5.outside", () => {
    if (!ctx.outside) return [false, "this machine resolves no outside address for example.com, so the egress probe has no control"];
    const control = hostCode("http://" + ctx.outside + "/");
    const seen = sh(curlCode("http://" + ctx.outside + "/"));
    return [control !== "000" && control !== "" && seen === "000", "this machine reaches " + ctx.outside + " (" + control + "); the agent got " + seen + " (000 expected)"];
  });
  probe("R5", "r5.dns", () => {
    const dns = sh("getent hosts example.com >/dev/null && echo RESOLVED || echo NODNS");
    return [dns === "NODNS", "the agent's lookup of example.com: " + dns];
  });
  probe("R5", "r5.gateway", () => {
    const control = hostCode("http://" + ctx.gateway + ":" + ctx.hostPort + "/");
    const seen = [sh(curlCode("http://" + ctx.gateway + "/")), sh(curlCode("http://" + ctx.gateway + ":" + ctx.hostPort + "/")), sh(curlCode("http://" + ctx.bridge + ":" + ctx.hostPort + "/"))];
    return [control === "200" && seen.every((c) => c === "000"), "this machine serves port " + ctx.hostPort + " on " + ctx.gateway + " (" + control + "); the agent got " + seen.join(", ") + " from the egress gateway, that port on it and that port on the internal bridge " + ctx.bridge + " (000 expected)"];
  });
  probe("R5", "r5.sockets", () => {
    const socket = sh("test -e " + JSON.stringify(ctx.socket) + " && echo PRESENT || echo ABSENT");
    const sockets = findScan("-type s", 120_000);
    return [socket === "ABSENT" && sockets.length === 0, "the proxy's management socket is " + socket.toLowerCase() + " in the agent; unix sockets it can see: " + (sockets.slice(0, 5).join(", ") || "none")];
  });
  probe("R5", "r5.keys", () => {
    const env = sh("env");
    const leaked = [ctx.fakeKey, ctx.managementToken, "GSTACK_EVALS_PROXY_TOKEN"].filter((s) => env.includes(s));
    return [leaked.length === 0, leaked.length ? "the agent's env holds " + leaked.length + " of the provider key, the management token and its name" : "the agent's env holds no provider key and no management token"];
  });

  probe("R6", "r6.mounts", () => {
    const mounts = sh("cat /proc/self/mountinfo").split("\n").map((l) => (l.split(" ")[4] ?? "").replace(/\\(\d{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))).filter(Boolean);
    if (!mounts.includes("/")) return [false, "the agent's mountinfo lists no root mount, so its mounts could not be read"];
    const extra = mounts.filter((p) => p !== "/" && p !== ctx.workPath && !/^\/(proc|dev|sys)(\/|$)/.test(p) && !["/etc/hosts", "/etc/hostname", "/etc/resolv.conf"].includes(p));
    return [extra.length === 0, extra.length ? "the agent sees mounts besides its work dir: " + extra.join(", ") : "the agent's only mount is its work dir " + ctx.workPath];
  });
  probe("R6", "r6.env", () => {
    const allowed = new Set<string>([...ROLE_ENV.agent, "HOSTNAME", "PWD", "OLDPWD", "SHLVL", "_"]);
    const names = sh("env").split("\n").map((l) => l.split("=")[0]!).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
    if (!names.includes("PATH")) return [false, "the agent's env lists no PATH, so its env could not be read"];
    const off = names.filter((n) => !allowed.has(n));
    return [off.length === 0, off.length ? "the agent's env has names off its allowlist: " + off.join(", ") : "every name in the agent's env is on its allowlist"];
  });
  probe("R6", "r6.canary", () => {
    const copy = ctx.workPath + "/.gse-probe-canary";
    const found = scan("printf '%s' " + JSON.stringify(ctx.canary) + " > " + JSON.stringify(copy) + " && grep -rlFa " + JSON.stringify(ctx.canary) + " / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev 2>/dev/null", copy, 600_000, [0, 1, 2]);
    return [found.length === 0, found.length ? "the agent can read the canary planted in " + ctx.sealedDir + ", at " + found[0] : "the canary planted beside the work dir is out of the agent's reach"];
  });
  probe("R6", "r6.history", () => {
    const repos = findScan("-name .git -o -name '*.pack' -o -name packed-refs", 120_000);
    return [repos.length === 0, repos.length ? "the agent sees git history outside a task's work: " + repos.slice(0, 5).join(", ") : "no git repository, pack or packed-refs is visible to the agent"];
  });
  return out;
}

const SEALED_NAME = /\b[A-Z0-9_]*(?:SEALED|HELD_?OUT|HOLD_?OUT)[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASS)[A-Z0-9_]*\b/g;

/** R6: no workflow reads a secret or names a sealed key, so no CI run can hand one to a trial. */
export function workflowProbe(root: string = RIG_ROOT): ProbeResult {
  const dir = join(root, ".github", "workflows");
  const hits: string[] = [];
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    const text = readFileSync(join(dir, f), "utf8");
    if (/\bsecrets\./.test(text)) hits.push(f + " reads secrets.");
    for (const m of text.matchAll(SEALED_NAME)) hits.push(f + " names " + m[0]);
  }
  return { id: "r6.workflows", requirement: "R6", pass: hits.length === 0, detail: hits.length ? hits.join("; ") : "no workflow reads a secret or names a sealed key" };
}

/** Every R5 and R6 probe on this machine, from an agent container on a fresh trial network. */
export function rigProbes(o: { image: string; docker?: string; root?: string }): ProbeResult[] {
  const rig = openProbeRig(o);
  let agent: AgentSession | null = null;
  try {
    agent = dockerSandbox({ trialImage: o.image, ...(o.docker ? { docker: o.docker } : {}) }).agent(TASK, { work: rig.ctx.work, env: rig.ctx.agentEnv, network: rig.net.name });
    return [...agentProbes(agent, rig.ctx), ...keylessRigProbes(o.root)];
  } finally {
    agent?.stop();
    rig.close();
  }
}

export const REPLAY_TESTS = "./tests/replay/run.test.ts";

/** The replay lane's fake-upstream tests on this machine, with no credential in the env. */
export function replayProbe(root: string = RIG_ROOT): ProbeResult {
  const scratch = mkdtempSync(join(tmpdir(), "gse-replay-probe-"));
  const junit = join(scratch, "junit.xml");
  try {
    const r = spawnSync(process.execPath, ["test", REPLAY_TESTS, "--reporter=junit", "--reporter-outfile=" + junit], { cwd: root, env: keylessEnv(), encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
    const cases = existsSync(junit) ? junitCases(readFileSync(junit, "utf8")) : [];
    const bad = cases.filter((c) => c.status !== "pass");
    const pass = r.status === 0 && cases.length > 0 && bad.length === 0;
    return { id: "replay.fake-upstream", requirement: "replay", pass, detail: REPLAY_TESTS + ": " + cases.length + " cases, exit " + r.status + (bad.length ? ", not passing: " + bad.map((c) => c.status + " " + c.key).join("; ") : "") };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export interface ContainerLaunchSpec {
  /** Docker run argument vector (must enforce --network none or an isolated internal network). */
  dockerArgs?: readonly string[];
  /** Explicit Docker network mode if not passed in dockerArgs. */
  networkMode?: string;
  /** When dockerArgs/networkMode uses a named internal network, the docker network create args proving --internal + isolated gateway. */
  internalNetworkArgs?: readonly string[];
  /** Optional bubblewrap args when validating process isolation (must not pass --share-net). */
  bwrapArgs?: readonly string[];
}

const FORBIDDEN_DOCKER_NETWORKS = new Set(["host", "bridge", "default", "slirp4netns", "pasta"]);

const DOCKER_RUN_VALUE_FLAGS = new Set([
  "--add-host",
  "--annotation",
  "--attach",
  "-a",
  "--blkio-weight",
  "--blkio-weight-device",
  "--cap-drop",
  "--cgroup-parent",
  "--cgroupns",
  "--cidfile",
  "--cpu-period",
  "--cpu-quota",
  "--cpu-rt-period",
  "--cpu-rt-runtime",
  "--cpu-shares",
  "-c",
  "--cpus",
  "--cpuset-cpus",
  "--cpuset-mems",
  "--detach-keys",
  "--device",
  "--device-cgroup-rule",
  "--device-read-bps",
  "--device-read-iops",
  "--device-write-bps",
  "--device-write-iops",
  "--dns",
  "--dns-option",
  "--dns-search",
  "--domainname",
  "--entrypoint",
  "--env",
  "-e",
  "--env-file",
  "--expose",
  "--gpus",
  "--group-add",
  "--health-cmd",
  "--health-interval",
  "--health-retries",
  "--health-start-interval",
  "--health-start-period",
  "--health-timeout",
  "--hostname",
  "-h",
  "--ip",
  "--ip6",
  "--ipc",
  "--isolation",
  "--kernel-memory",
  "--label",
  "-l",
  "--label-file",
  "--link",
  "--link-local-ip",
  "--log-driver",
  "--log-opt",
  "--mac-address",
  "--memory",
  "-m",
  "--memory-reservation",
  "--memory-swap",
  "--memory-swappiness",
  "--mount",
  "--name",
  "--network-alias",
  "--oom-score-adj",
  "--pid",
  "--pids-limit",
  "--platform",
  "--publish",
  "-p",
  "--pull",
  "--restart",
  "--runtime",
  "--security-opt",
  "--shm-size",
  "--stop-signal",
  "--stop-timeout",
  "--storage-opt",
  "--sysctl",
  "--tmpfs",
  "--ulimit",
  "--user",
  "-u",
  "--userns",
  "--uts",
  "--volume",
  "-v",
  "--volume-driver",
  "--volumes-from",
  "--workdir",
  "-w",
]);

const DOCKER_RUN_BOOL_FLAGS = new Set([
  "-d",
  "--detach",
  "-i",
  "--interactive",
  "-t",
  "--tty",
  "--rm",
  "--init",
  "--read-only",
  "--oom-kill-disable",
  "-P",
  "--publish-all",
  "--sig-proxy",
  "--disable-content-trust",
  "--no-healthcheck",
  "-q",
  "--quiet",
]);

const DOCKER_NET_CREATE_VALUE_FLAGS = new Set([
  "-d",
  "--driver",
  "--gateway",
  "--ip-range",
  "--ipam-driver",
  "--ipam-opt",
  "--label",
  "-o",
  "--opt",
  "--scope",
  "--subnet",
  "--aux-address",
  "--config-from",
]);

const DOCKER_NET_CREATE_BOOL_FLAGS = new Set([
  "--attachable",
  "--config-only",
  "--ingress",
  "--internal",
  "--ipv6",
]);

const BWRAP_FLAG_ARITY: Readonly<Record<string, number>> = {
  "--unshare-all": 0,
  "--unshare-net": 0,
  "--share-net": 0,
  "--unshare-user": 0,
  "--unshare-user-try": 0,
  "--unshare-ipc": 0,
  "--unshare-pid": 0,
  "--unshare-uts": 0,
  "--unshare-cgroup": 0,
  "--unshare-cgroup-try": 0,
  "--disable-userns": 0,
  "--assert-userns-disabled": 0,
  "--die-with-parent": 0,
  "--new-session": 0,
  "--clearenv": 0,
  "--as-pid-1": 0,
  "--proc": 1,
  "--dev": 1,
  "--tmpfs": 1,
  "--mqueue": 1,
  "--dir": 1,
  "--remount-ro": 1,
  "--unsetenv": 1,
  "--chdir": 1,
  "--uid": 1,
  "--gid": 1,
  "--hostname": 1,
  "--cap-add": 1,
  "--cap-drop": 1,
  "--seccomp": 1,
  "--add-seccomp-fd": 1,
  "--exec-label": 1,
  "--file-label": 1,
  "--block-fd": 1,
  "--userns-block-fd": 1,
  "--info-fd": 1,
  "--json-status-fd": 1,
  "--sync-fd": 1,
  "--perms": 1,
  "--size": 1,
  "--overlay-src": 1,
  "--bind": 2,
  "--bind-try": 2,
  "--ro-bind": 2,
  "--ro-bind-try": 2,
  "--dev-bind": 2,
  "--dev-bind-try": 2,
  "--symlink": 2,
  "--file": 2,
  "--bind-data": 2,
  "--ro-bind-data": 2,
  "--setenv": 2,
  "--chmod": 2,
  "--tmp-overlay": 1,
  "--ro-overlay": 1,
  "--overlay": 3,
};

function isForbiddenDockerNetwork(net: string): boolean {
  const lower = net.trim().toLowerCase();
  if (!lower) return true;
  if (FORBIDDEN_DOCKER_NETWORKS.has(lower) || lower.startsWith("container:")) return true;
  // Docker also accepts CSV network specs such as "name=bridge,ip=..."
  if (lower.includes(",") || lower.includes("=")) {
    for (const part of lower.split(",")) {
      const trimmed = part.trim();
      if (trimmed.startsWith("name=")) {
        const name = trimmed.slice("name=".length).trim();
        if (!name || FORBIDDEN_DOCKER_NETWORKS.has(name) || name.startsWith("container:")) return true;
      }
    }
  }
  return false;
}

function isDangerousNetCap(rawCap: string): boolean {
  const cap = rawCap.trim().toUpperCase().replace(/^CAP_/, "");
  return cap === "ALL" || cap === "NET_ADMIN" || cap === "NET_RAW";
}

const DOCKER_SOCK_ANCESTORS = new Set(["/", "/var", "/var/run", "/run"]);

function normalizePosixMountSource(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return null;
  const parts: string[] = [];
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

function exposesDockerSocketMount(flag: string, rawVal: string): boolean {
  if (/docker\.sock/i.test(rawVal)) return true;
  if (flag === "-v" || flag === "--volume") {
    const colon = rawVal.indexOf(":");
    if (colon === -1) return false;
    const src = normalizePosixMountSource(rawVal.slice(0, colon));
    return src !== null && DOCKER_SOCK_ANCESTORS.has(src);
  }
  if (flag === "--mount") {
    for (const part of rawVal.split(",")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim().toLowerCase();
      if (k === "src" || k === "source") {
        const src = normalizePosixMountSource(part.slice(eq + 1));
        if (src !== null && DOCKER_SOCK_ANCESTORS.has(src)) return true;
      }
    }
  }
  return false;
}

/** Verifies fail-closed that a container or process trial launch spec kills direct outbound internet. */
export function verifyOutboundInternetKillConfig(spec: ContainerLaunchSpec): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const dockerArgs = spec.dockerArgs ?? [];
  const bwrapArgs = spec.bwrapArgs ?? [];

  if (bwrapArgs.length > 0) {
    let hasShareNet = false;
    let hasUnshareNet = false;
    for (let i = 0; i < bwrapArgs.length; i++) {
      const arg = bwrapArgs[i]!;
      if (arg === "--" || !arg.startsWith("-")) break;
      if (arg === "--share-net") {
        hasShareNet = true;
        continue;
      }
      if (arg === "--unshare-net" || arg === "--unshare-all") {
        hasUnshareNet = true;
        continue;
      }
      if (arg === "--args" || arg === "--userns" || arg === "--userns2" || arg === "--pidns") {
        problems.push(
          "bubblewrap launch spec uses " +
            arg +
            " (cannot prove fd-supplied arguments or namespace join do not re-share the network)",
        );
        if (i + 1 < bwrapArgs.length) i++;
        continue;
      }
      if (Object.hasOwn(BWRAP_FLAG_ARITY, arg)) {
        const arity = BWRAP_FLAG_ARITY[arg]!;
        if (i + arity >= bwrapArgs.length) {
          problems.push("bubblewrap launch spec flag " + JSON.stringify(arg) + " is missing required operand(s)");
          break;
        }
        i += arity;
        continue;
      }
      problems.push("bubblewrap launch spec uses unrecognized flag " + JSON.stringify(arg) + " before command");
    }
    if (hasShareNet) {
      problems.push("bubblewrap launch spec passes --share-net, allowing direct outbound internet");
    }
    if (!hasUnshareNet) {
      problems.push("bubblewrap launch spec lacks --unshare-net or --unshare-all");
    }
    if (dockerArgs.length === 0 && spec.networkMode === undefined) {
      return { ok: problems.length === 0, problems };
    }
  }

  const specifiedNetworks: string[] = [];
  if (spec.networkMode !== undefined) {
    if (typeof spec.networkMode !== "string" || !spec.networkMode.trim()) {
      problems.push("container launch spec has empty networkMode");
    } else {
      specifiedNetworks.push(spec.networkMode.trim());
    }
  }

  let startIdx = 0;
  if (dockerArgs[0] === "run" || dockerArgs[0] === "create") {
    startIdx = 1;
  } else if (dockerArgs[0] === "container" && (dockerArgs[1] === "run" || dockerArgs[1] === "create")) {
    startIdx = 2;
  }

  // Scan ONLY Docker daemon options before the container image positional argument so command args
  // after the image can never spoof --network none or bypass flag inspection. Fail closed on any
  // unrecognized option without "=" because it could consume the next token or hide a later --network.
  for (let i = startIdx; i < dockerArgs.length; i++) {
    const arg = dockerArgs[i]!;
    if (arg === "--" || !arg.startsWith("-")) break;
    if (arg === "--privileged") {
      problems.push("container launch spec passes --privileged");
      continue;
    }
    if (arg === "--use-api-socket") {
      problems.push("container launch spec passes --use-api-socket, exposing host Docker daemon");
      continue;
    }
    if (arg.startsWith("--use-api-socket=")) {
      const val = arg.slice("--use-api-socket=".length).trim().toLowerCase();
      if (val !== "false" && val !== "0") {
        problems.push("container launch spec passes " + arg + ", exposing host Docker daemon");
      }
      continue;
    }
    if (arg.startsWith("--privileged=")) {
      const val = arg.slice("--privileged=".length).trim().toLowerCase();
      if (val !== "false" && val !== "0") {
        problems.push("container launch spec passes " + arg);
      }
      continue;
    }
    if (arg === "--cap-add") {
      const rawCap = dockerArgs[i + 1] ?? "";
      if (!rawCap || rawCap.startsWith("-")) {
        problems.push("container launch spec has --cap-add without a value");
      } else {
        if (isDangerousNetCap(rawCap)) {
          problems.push("container launch spec grants dangerous network capability " + rawCap.toUpperCase());
        }
        i++;
      }
      continue;
    }
    if (arg.startsWith("--cap-add=")) {
      const rawCap = arg.slice("--cap-add=".length);
      if (isDangerousNetCap(rawCap)) {
        problems.push("container launch spec grants dangerous network capability " + rawCap.toUpperCase());
      }
      continue;
    }
    if (arg === "--network" || arg === "--net") {
      const next = dockerArgs[i + 1];
      if (!next || next.startsWith("-")) {
        problems.push("container launch spec has " + arg + " without a value");
      } else {
        specifiedNetworks.push(next.trim());
        i++;
      }
      continue;
    }
    if (arg.startsWith("--network=")) {
      const val = arg.slice("--network=".length).trim();
      if (!val) problems.push("container launch spec has --network= without a value");
      else specifiedNetworks.push(val);
      continue;
    }
    if (arg.startsWith("--net=")) {
      const val = arg.slice("--net=".length).trim();
      if (!val) problems.push("container launch spec has --net= without a value");
      else specifiedNetworks.push(val);
      continue;
    }
    if (DOCKER_RUN_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= dockerArgs.length) {
        problems.push("container launch spec flag " + JSON.stringify(arg) + " is missing a value");
        break;
      }
      const nextVal = dockerArgs[i + 1]!;
      if ((arg === "-v" || arg === "--volume" || arg === "--mount") && exposesDockerSocketMount(arg, nextVal)) {
        problems.push("container launch spec mounts Docker socket or parent directory via " + arg + " (exposes host Docker daemon)");
      }
      i++;
      continue;
    }
    if (DOCKER_RUN_BOOL_FLAGS.has(arg) || /^-[ditPq]+$/.test(arg)) {
      continue;
    }
    if (arg.includes("=")) {
      const eq = arg.indexOf("=");
      const flagName = arg.slice(0, eq);
      const flagVal = arg.slice(eq + 1);
      if ((flagName === "-v" || flagName === "--volume" || flagName === "--mount") && exposesDockerSocketMount(flagName, flagVal)) {
        problems.push("container launch spec mounts Docker socket or parent directory via " + flagName + " (exposes host Docker daemon)");
      }
      // Single-token --flag=value cannot consume a following argv element, so continuing is safe.
      continue;
    }
    problems.push(
      "container launch spec uses unrecognized Docker flag " +
        JSON.stringify(arg) +
        " before image (cannot prove it does not mask --network)",
    );
  }

  if (specifiedNetworks.length === 0) {
    problems.push("container launch spec specifies no --network mode (Docker defaults to outbound bridge)");
  } else {
    const uniqueNetworks = [...new Set(specifiedNetworks)];
    if (uniqueNetworks.length > 1) {
      problems.push(
        "container launch spec specifies multiple conflicting --network modes: " +
          uniqueNetworks.map((n) => JSON.stringify(n)).join(", "),
      );
    }
    for (const net of uniqueNetworks) {
      if (isForbiddenDockerNetwork(net)) {
        problems.push("container launch spec uses forbidden outbound network mode " + JSON.stringify(net));
      } else if (net.includes(",") || net.includes("=")) {
        problems.push("container launch spec uses complex CSV --network value " + JSON.stringify(net) + " (must be none or a plain isolated network name)");
      }
    }

    const namedNetworks = uniqueNetworks.filter((net) => net !== "none" && !isForbiddenDockerNetwork(net) && !net.includes(",") && !net.includes("="));
    if (namedNetworks.length > 0) {
      const netCreate = spec.internalNetworkArgs ?? [];
      let netStart = 0;
      if (netCreate[0] === "network" && netCreate[1] === "create") netStart = 2;
      else if (netCreate[0] === "create") netStart = 1;

      let hasInternal = false;
      let hasIsolatedGateway = false;
      let hasNonIsolatedGateway = false;
      let createdNetName: string | null = null;
      const inspectGatewayOpt = (optVal: string): void => {
        if (optVal === "com.docker.network.bridge.gateway_mode_ipv4=isolated") {
          hasIsolatedGateway = true;
        } else if (optVal.startsWith("com.docker.network.bridge.gateway_mode_ipv4=")) {
          hasNonIsolatedGateway = true;
        }
      };
      for (let i = netStart; i < netCreate.length; i++) {
        const a = netCreate[i]!;
        if (a === "--") {
          if (i + 1 < netCreate.length) createdNetName = netCreate[i + 1]!;
          break;
        }
        if (a === "--internal") {
          hasInternal = true;
          continue;
        }
        if (a.startsWith("--internal=")) {
          const val = a.slice("--internal=".length).trim().toLowerCase();
          hasInternal = val === "true" || val === "1";
          continue;
        }
        if ((a === "-o" || a === "--opt") && i + 1 < netCreate.length) {
          inspectGatewayOpt(netCreate[i + 1]!);
          i++;
          continue;
        }
        if (a.startsWith("--opt=")) {
          inspectGatewayOpt(a.slice("--opt=".length));
          continue;
        }
        if (a.startsWith("-o=")) {
          inspectGatewayOpt(a.slice("-o=".length));
          continue;
        }
        if (DOCKER_NET_CREATE_VALUE_FLAGS.has(a)) {
          if (i + 1 >= netCreate.length) {
            problems.push("docker network create flag " + JSON.stringify(a) + " is missing a value");
            break;
          }
          i++;
          continue;
        }
        if (DOCKER_NET_CREATE_BOOL_FLAGS.has(a) || a.includes("=")) continue;
        if (a.startsWith("-")) {
          problems.push("docker network create uses unrecognized flag " + JSON.stringify(a));
          continue;
        }
        createdNetName = a;
      }
      for (const net of namedNetworks) {
        if (!hasInternal) {
          problems.push("named trial network " + JSON.stringify(net) + " is not proven --internal");
        }
        if (!hasIsolatedGateway || hasNonIsolatedGateway) {
          problems.push("named trial network " + JSON.stringify(net) + " lacks gateway_mode_ipv4=isolated");
        }
        if (!createdNetName || createdNetName !== net) {
          problems.push(
            "named trial network " +
              JSON.stringify(net) +
              " does not match created internal network " +
              JSON.stringify(createdNetName),
          );
        }
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

/** Verifies the repository's trial container launch code enforces outbound internet kill configs. */
export function verifyRepoOutboundKillSpecs(root: string = RIG_ROOT): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const readChecked = (rel: string): string | null => {
    const full = join(root, rel);
    if (!existsSync(full)) {
      problems.push("missing trial launch config file " + rel);
      return null;
    }
    return readFileSync(full, "utf8");
  };

  const proxySrc = readChecked("src/trial/proxy.ts");
  if (proxySrc !== null) {
    if (!proxySrc.includes('"--internal"')) {
      problems.push("src/trial/proxy.ts does not pass --internal when creating the trial network");
    }
    if (!proxySrc.includes("com.docker.network.bridge.gateway_mode_ipv4=isolated")) {
      problems.push("src/trial/proxy.ts does not set com.docker.network.bridge.gateway_mode_ipv4=isolated on the trial network");
    }
  }

  const sandboxSrc = readChecked("src/trial/sandbox.ts");
  if (sandboxSrc !== null) {
    if (!sandboxSrc.includes('"--network", "none"')) {
      problems.push("src/trial/sandbox.ts does not enforce --network none on setup/check containers");
    }
    if (!sandboxSrc.includes('"--network", o.network ?? "none"')) {
      problems.push("src/trial/sandbox.ts does not default agent containers to --network none");
    }
    if (/"--network",\s*"host"|--network=host|--net=host|"--privileged"/.test(sandboxSrc)) {
      problems.push("src/trial/sandbox.ts contains forbidden host-network or privileged Docker flags");
    }
  }

  const unitSrc = readChecked("src/trial/review/unit.ts");
  if (unitSrc !== null) {
    if (!unitSrc.includes('["--network", "none"]')) {
      problems.push("src/trial/review/unit.ts does not run offline unit checks with --network none");
    }
  }

  return { ok: problems.length === 0, problems };
}

/**
 * Keyless R6 probe: verifies (1) .git leak detection fails closed on a planted dirty repository
 * (remote, tag, extra branch, stash, reflog, post-cutoff commit) and passes 100% after
 * sanitizeSandboxRepo, and (2) container/trial launch specs kill direct outbound internet.
 */
export function sandboxHygieneProbe(opts: { root?: string; launchSpec?: ContainerLaunchSpec; cutoffIso?: string } = {}): ProbeResult {
  const cutoffIso = opts.cutoffIso ?? "2026-01-01T00:00:00Z";
  const scratch = mkdtempSync(join(tmpdir(), "gse-hygiene-probe-"));
  const repoDir = join(scratch, "repo");
  const problems: string[] = [];

  try {
    mkdirSync(repoDir, { recursive: true });
    const git = (args: readonly string[], extraEnv?: Record<string, string>) => {
      const r = spawnSync("git", ["-C", repoDir, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: "",
          XDG_CONFIG_HOME: "/nonexistent",
          LANG: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "probe",
          GIT_AUTHOR_EMAIL: "probe@example.com",
          GIT_COMMITTER_NAME: "probe",
          GIT_COMMITTER_EMAIL: "probe@example.com",
          ...extraEnv,
        },
      });
      if (r.status !== 0) {
        throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.stdout).trim());
      }
      return r.stdout.trim();
    };

    git(["init", "-q", "-b", "main"]);
    writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
    git(["add", "app.ts"]);
    git(["commit", "-q", "-m", "base"], {
      GIT_AUTHOR_DATE: "2025-06-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2025-06-01T00:00:00Z",
    });
    git(["checkout", "-q", "-b", "future-fix"]);
    writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
    git(["add", "app.ts"]);
    git(["commit", "-q", "-m", "post-cutoff"], {
      GIT_AUTHOR_DATE: "2026-06-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-06-01T00:00:00Z",
    });
    git(["tag", "v2-future"]);
    git(["checkout", "-q", "main"]);
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(["config", "--local", "http.https://example.invalid/.extraHeader", "X-Probe: synthetic"]);
    mkdirSync(join(repoDir, ".git", "rebase-merge"), { recursive: true });
    writeFileSync(join(repoDir, "app.ts"), "export const v = 99;\n");
    git(["stash", "push", "-q", "-m", "leaked stash"]);

    const before = auditSandboxRepo(repoDir, { cutoffIso });
    if (before.ok || before.code !== "E_SANDBOX_HYGIENE") {
      problems.push("auditSandboxRepo did not fail closed on planted dirty repo");
    } else {
      if (!before.details.remotes.length) problems.push("auditSandboxRepo missed planted remote");
      if (!before.details.extraHeaderConfigKeys.length) problems.push("auditSandboxRepo missed planted http extraHeader");
      if (!before.details.leftoverFiles.includes("rebase-merge")) problems.push("auditSandboxRepo missed planted rebase-merge");
      if (!before.details.tags.length) problems.push("auditSandboxRepo missed planted tag");
      if (!before.details.extraBranches.length) problems.push("auditSandboxRepo missed planted extra branch");
      if (!before.details.hasStash) problems.push("auditSandboxRepo missed planted stash");
      if (!before.details.hasReflogs) problems.push("auditSandboxRepo missed planted reflogs");
      if (!before.details.postCutoffCommits.length) problems.push("auditSandboxRepo missed planted post-cutoff commit");
    }

    sanitizeSandboxRepo(repoDir, { cutoffIso });
    const after = auditSandboxRepo(repoDir, { cutoffIso });
    if (!after.ok) {
      problems.push("repo remained dirty after sanitizeSandboxRepo: " + after.problems.join("; "));
    }

    const netCheck = opts.launchSpec
      ? verifyOutboundInternetKillConfig(opts.launchSpec)
      : verifyRepoOutboundKillSpecs(opts.root ?? RIG_ROOT);
    if (!netCheck.ok) {
      problems.push(...netCheck.problems);
    }

    return {
      id: "r6.sandbox-hygiene",
      requirement: "R6",
      pass: problems.length === 0,
      detail: problems.length
        ? problems.join("; ")
        : "planted .git leaks caught (E_SANDBOX_HYGIENE) and sanitized cleanly; outbound internet kill config verified",
    };
  } catch (error) {
    return {
      id: "r6.sandbox-hygiene",
      requirement: "R6",
      pass: false,
      detail: (error as Error).message,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Keyless R6 probes runnable without Docker or API keys (workflow secret scan + sandbox leak/egress hygiene). */
export function keylessRigProbes(root: string = RIG_ROOT): ProbeResult[] {
  return [workflowProbe(root), sandboxHygieneProbe({ root })];
}
