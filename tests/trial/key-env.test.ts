// Copyright (c) 2026 Garry Tan. MIT License.
// The one key filter every lane uses for Harbor's own process env (src/trial/env.ts keylessEnv, dropKeyEnv) and the env -u
// list on every shell harbor run line. Harbor at its pin (f3a5a92) hands its process env to docker compose for file
// interpolation only, and our agents forward named variables into the container, so this filter keeps keys out of the
// harness process that holds the session's container.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { harborEnv } from "../../lanes/decision-routing/host/controller.ts";
import { dropKeyEnv, fixtureEnvProblem, HARBOR_KEEP_ENV, isKeyEnv, KEY_SHAPE, keylessEnv, KNOWN_KEY_ENV, trialEnv, TrialEnvError, type EnvRole } from "../../src/trial/env.ts";

const TOP = join(import.meta.dir, "../..");
/** The key names configured on this project's machines (Capy project env, 2026-11-22). */
const PROJECT_KEYS = ["AGENTRUN_API_KEY", "AGENTRUN_BASE_URL", "ANTHROPIC_API_KEY", "EXA_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "TYPESAFE_API_KEY", "UBICLOUD_API_KEY"];
const planted = () => Object.fromEntries([...KNOWN_KEY_ENV, ...PROJECT_KEYS].map((k) => [k, "planted-not-a-key-" + k.toLowerCase()]));
const tracked = (...globs: string[]) => spawnSync("git", ["ls-files", "-z", "--", ...globs], { cwd: TOP, encoding: "utf8" }).stdout.split("\0").filter(Boolean);

describe("the shared key filter", () => {
  // Value: protects=no known key name reaches Harbor's process from any lane; fails_when=a project key such as EXA_API_KEY, AGENTRUN_API_KEY or AGENTRUN_BASE_URL, or a new vendor's *_API_KEY, passes the filter; why_new=the pf, h2h, statemachines and eng-build filters named providers and let EXA and AgentRun keys through; seam=isKeyEnv, keylessEnv, dropKeyEnv; no_claim=what Harbor does with the env
  test("drops every known and project key name and anything shaped like a secret, and keeps the rest", () => {
    for (const k of [...KNOWN_KEY_ENV, ...PROJECT_KEYS, "NEWVENDOR_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "SOME_SECRET", "DB_PASSWORD", "AGENTRUN_REGION"]) expect(isKeyEnv(k)).toBe(true);
    const keep = { PATH: "/usr/bin:/bin", HOME: "/home/u", DOCKER_HOST: "unix:///var/run/docker.sock", PYTHONPATH: "/a", UBI_OWNER: "GEVA-1", HARBOR_TELEMETRY: "0" };
    expect(keylessEnv({ ...planted(), ...keep, UNSET: undefined })).toEqual(keep);
    const env: Record<string, string | undefined> = { ...planted(), ...keep };
    dropKeyEnv(env);
    expect(env).toEqual(keep);
  });

  /** The eval archive's names (Capy project env, 2026-11-29), and generic key-id and identity names from any issuer. */
  const ARCHIVE = ["EVAL_ARCHIVE_S3_ENDPOINT", "EVAL_ARCHIVE_S3_BUCKET", "EVAL_ARCHIVE_S3_REGION", "EVAL_ARCHIVE_S3_ACCESS_KEY_ID", "EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY", "EVAL_ARCHIVE_AGE_IDENTITY"];
  const SHAPED = ["KEY_ID", "AWS_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID", "SOME_VENDOR_KEY_ID", "AGE_IDENTITY", "SOME_SIGNING_IDENTITY", "EVAL_ARCHIVE_NEW_SETTING"];

  // Value: protects=the eval archive's storage credentials and location never reach Harbor's process or a trial child; fails_when=an EVAL_ARCHIVE_ name, or a *_KEY_ID or *_IDENTITY name, passes keylessEnv or is accepted by trialEnv; why_new=EVAL_ARCHIVE_S3_ACCESS_KEY_ID, the archive's endpoint, bucket, region and age identity matched no key shape; seam=KNOWN_KEY_ENV, KEY_SHAPE, fixtureEnvProblem; no_claim=what the archive holds
  test("drops and refuses every eval archive name and every *_KEY_ID or *_IDENTITY name", () => {
    for (const k of [...ARCHIVE, ...SHAPED]) expect({ k, key: isKeyEnv(k) }).toEqual({ k, key: true });
    for (const k of ARCHIVE) expect(KNOWN_KEY_ENV).toContain(k);
    const keep = { PATH: "/usr/bin:/bin", HOME: "/home/u" };
    const planted = Object.fromEntries([...ARCHIVE, ...SHAPED].map((k) => [k, "planted-not-a-key-" + k.toLowerCase()]));
    expect(keylessEnv({ ...planted, ...keep })).toEqual(keep);
    const env: Record<string, string | undefined> = { ...planted, ...keep };
    dropKeyEnv(env);
    expect(env).toEqual(keep);
    const roles: EnvRole[] = ["setup", "agent", "check", "proxy"];
    for (const k of [...ARCHIVE, ...SHAPED]) {
      expect({ k, problem: fixtureEnvProblem(k) === null }).toEqual({ k, problem: false });
      for (const role of roles) {
        expect(() => trialEnv(role, { [k]: "x" }, [], planted)).toThrow(TrialEnvError);
        if (role !== "proxy") expect(() => trialEnv(role, {}, [k], planted)).toThrow(TrialEnvError);
      }
    }
  });

  test("the decision-routing controller's Harbor env holds none of them", () => {
    const env = harborEnv({ PATH: "/bin", ...planted() }, { socket: "/s.sock", token: "tok", base: "http://127.0.0.1:9" }, "/agent");
    expect(Object.keys(env).filter((k) => KNOWN_KEY_ENV.includes(k) || PROJECT_KEYS.includes(k))).toEqual([]);
  });
});

describe("every lane uses it", () => {
  /** TypeScript that starts Harbor, or names its binary: each must take its env from the shared filter. */
  const LAUNCH = /\?\? "harbor"|"harbor", "run"|\.harbor, "run"/;
  /** Files that name Harbor's binary only to print its version, with no env. */
  const VERSION_ONLY = ["lanes/eng-planted/stages/commands.ts"];

  // Value: protects=a lane that starts Harbor builds its env with keylessEnv or dropKeyEnv, never a filter of its own; fails_when=a new or edited launcher spawns Harbor with its own deny-list or the caller's whole env; why_new=fourteen copies of one provider regex drifted from the key list; seam=the import of src/trial/env.ts in each launcher; no_claim=the env a launcher passes is the filtered one, which the per-lane tests check
  test("each TypeScript Harbor launcher imports the shared filter and defines no key list of its own", () => {
    const launchers = tracked("lanes/*.ts", "quick/*.ts", "src/*.ts").filter((f) => !VERSION_ONLY.includes(f) && LAUNCH.test(readFileSync(join(TOP, f), "utf8")));
    expect(launchers.length).toBeGreaterThanOrEqual(10);
    for (const f of launchers) {
      const src = readFileSync(join(TOP, f), "utf8");
      expect({ f, shared: /import \{[^}]*\b(keylessEnv|dropKeyEnv)\b[^}]*\} from "[./]+\/src\/trial\/env\.ts"/.test(src) }).toEqual({ f, shared: true });
      expect({ f, own: /const (KEYS|PROVIDER_KEYS|SECRET_ENV) = /.test(src) }).toEqual({ f, own: false });
    }
  });

  // Value: protects=every shell harbor run line unsets every known key name before Harbor starts; fails_when=a script runs harbor with the caller's env, or its env -u list misses a name in KNOWN_KEY_ENV; why_new=vm-run.sh and route-check.sh unset three or four providers only; seam=the env -u flags on each logical harbor run line; no_claim=the scripts run, which their own tests check
  test("each shell harbor run line runs under env -u for every known key name", () => {
    const lines = tracked("*.sh").flatMap((f) => readFileSync(join(TOP, f), "utf8").replace(/\\\n/g, " ").split("\n").filter((l) => /\bharbor run\b/.test(l) && !/pkill|^\s*#/.test(l)).map((l) => ({ f, l })));
    expect(lines.length).toBeGreaterThanOrEqual(9);
    for (const { f, l } of lines) {
      const before = l.slice(0, l.indexOf("harbor run"));
      expect({ f, missing: KNOWN_KEY_ENV.filter((k) => !new RegExp("\\benv\\b[^|;&]*-u " + k + "\\b").test(before)) }).toEqual({ f, missing: [] });
    }
  });
  /** The shell form of KEY_SHAPE: every name in the caller's env that looks like a key, as env -u flags. */
  const KEYUNSET = "keyunset=$(compgen -e | { grep -iE '" + KEY_SHAPE.source + "' || true; } | { grep -vxE '" + HARBOR_KEEP_ENV.join("|") + "' || true; } | sed 's/^/-u /' | tr '\\n' ' ')";

  // Value: protects=a shell harbor run line drops every name shaped like a key, not only the listed ones; fails_when=a script runs harbor without env $keyunset, defines it from a pattern other than KEY_SHAPE, or the definition lets AWS_ACCESS_KEY_ID through; why_new=the env -u lists named keys only, so AWS_* or a future *_KEY_ID on a runner reached Harbor; seam=the keyunset line before each harbor run; no_claim=the scripts run end to end
  test("each shell harbor run line also unsets every name shaped like a key", () => {
    const files = tracked("*.sh").filter((f) => /\bharbor run\b/.test(readFileSync(join(TOP, f), "utf8")) && /-u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN/.test(readFileSync(join(TOP, f), "utf8")));
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const f of files) {
      const lines = readFileSync(join(TOP, f), "utf8").split("\n");
      lines.forEach((l, i) => {
        if (!l.includes("-u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN")) return;
        expect({ f, line: i + 1, uses: l.includes("env $keyunset-u ANTHROPIC_API_KEY"), defined: lines[i - 1]!.trim() === KEYUNSET }).toEqual({ f, line: i + 1, uses: true, defined: true });
      });
    }
    const planted = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "R2_ACCESS_KEY_ID", "EVAL_ARCHIVE_S3_BUCKET", "EVAL_ARCHIVE_AGE_IDENTITY", "NEWVENDOR_API_KEY"];
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", KEEP_ME: "1", ...Object.fromEntries(HARBOR_KEEP_ENV.map((k) => [k, "planted-management-token"])), ...Object.fromEntries(planted.map((k) => [k, "planted-not-a-key"])) };
    const r = spawnSync("bash", ["-c", "set -euo pipefail; " + KEYUNSET + "; env $keyunset bash -c 'compgen -e'"], { env, encoding: "utf8" });
    expect(r.status).toBe(0);
    const left = r.stdout.split("\n");
    expect(left).toContain("KEEP_ME");
    for (const k of HARBOR_KEEP_ENV) expect(left).toContain(k);
    expect(planted.filter((k) => left.includes(k))).toEqual([]);
  });
});
