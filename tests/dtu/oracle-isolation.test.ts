import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildIsolatedCandidateAppCommand,
  candidateUidGid,
  gradeAxis3Transplant,
  hashLockedConfigs,
  loadUnitLayout,
  oracleSupportsIsolatedControl,
  oracleSupportsServeTwins,
  runOfflineOracleAxes,
  runTwoContainerOracle,
  type DtuTwoContainerOracleOptions,
} from "../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dtu-iso-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function detectLiveDockerImage(): string | null {
  const docker = process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const ping = spawnSync(docker, ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 5000 });
  if (ping.status !== 0) return null;
  for (const tag of ["gstack-evals-dtu-py:dev", "gstack-evals-dtu-py:latest"]) {
    const img = spawnSync(docker, ["image", "inspect", tag], { encoding: "utf8", timeout: 5000 });
    if (img.status === 0) return tag;
  }
  return null;
}

function detectLiveTsDockerImage(): string | null {
  const docker = process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const ping = spawnSync(docker, ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 5000 });
  if (ping.status !== 0) return null;
  for (const tag of ["gstack-evals-dtu-ts:dev", "gstack-evals-dtu-node:dev", "gstack-evals-dtu-ts:latest"]) {
    const img = spawnSync(docker, ["image", "inspect", tag], { encoding: "utf8", timeout: 5000 });
    if (img.status === 0) return tag;
  }
  return null;
}

const LIVE_DTU_PY_IMAGE = detectLiveDockerImage();
const LIVE_DTU_TS_IMAGE = detectLiveTsDockerImage();

describe("Two-container + separate-UID oracle isolation (keyless unit tests)", () => {
  test("runOfflineOracleAxes dispatches to twoContainerDriver when oracle supports --isolated-control, staging only production_paths without hooks", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    expect(oracleSupportsIsolatedControl(layout.oracleDir, layout.meta.language)).toBe(true);

    const candDir = mkTmp();
    cpSync(layout.goldDir, candDir, { recursive: true });
    writeFileSync(join(candDir, "sitecustomize.py"), "raise RuntimeError('should be stripped')\n");
    writeFileSync(join(candDir, "app", "usercustomize.py"), "raise RuntimeError('should be stripped')\n");
    mkdirSync(join(candDir, "tests"), { recursive: true });
    writeFileSync(join(candDir, "tests", "evil.py"), "print('not production')\n");

    let captured: DtuTwoContainerOracleOptions | null = null;
    let candidateTreeHasHooks = true;
    let candidateTreeHasTests = true;
    let candidateTreeHasOracle = true;

    const report = runOfflineOracleAxes({
      unit: layout.meta,
      appDir: candDir,
      oracleDir: layout.oracleDir,
      image: "mock-dtu-py",
      twoContainerDriver: (opts) => {
        captured = opts;
        candidateTreeHasHooks =
          existsSync(join(opts.candidateWorkDir, "sitecustomize.py")) ||
          existsSync(join(opts.candidateWorkDir, "app", "usercustomize.py"));
        candidateTreeHasTests = existsSync(join(opts.candidateWorkDir, "tests"));
        candidateTreeHasOracle = existsSync(join(opts.candidateWorkDir, "run_oracle.py"));

        const payload = JSON.stringify({
          axis1: Array.from({ length: 6 }, (_, i) => ({ id: "a1_" + i, passed: true, defect_kind: "semantic" })),
          axis2: Array.from({ length: 8 }, (_, i) => ({ id: "a2_" + i, passed: true, defect_kind: "semantic" })),
          axis4: Array.from({ length: 5 }, (_, i) => ({ id: "a4_" + i, passed: true, defect_kind: "semantic" })),
        });
        const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
        writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });

    expect(captured).not.toBeNull();
    expect(captured!.candidateWorkDir).not.toBe(captured!.oracleDir);
    expect(captured!.candidateWorkDir).not.toBe(captured!.outDir);
    expect(captured!.nonce).toMatch(/^[a-f0-9]{32,}$/);
    expect(candidateTreeHasHooks).toBe(false);
    expect(candidateTreeHasTests).toBe(false);
    expect(candidateTreeHasOracle).toBe(false);
    expect(report.axis1.all_pass).toBe(true);
    expect(report.axis2.all_pass).toBe(true);
    expect(report.axis4.all_pass).toBe(true);
  });

  test("candidate UID is unprivileged nobody (65534:65534) and isolated Python app command runs under python3 -I", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    expect(candidateUidGid()).toBe("65534:65534");
    const cmd = buildIsolatedCandidateAppCommand(layout.meta, 18999);
    expect(cmd[0]).toBe("python3");
    expect(cmd[1]).toBe("-I");
    expect(cmd).toContain("18999");
  });

  test("two-container runner fails closed on forged HMAC or non-zero oracle exit", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    expect(() =>
      runOfflineOracleAxes({
        unit: layout.meta,
        appDir: layout.goldDir,
        oracleDir: layout.oracleDir,
        image: "mock-dtu-py",
        twoContainerDriver: (opts) => {
          const payload = JSON.stringify({ axis1: [], axis2: [], axis4: [] });
          writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac: "0".repeat(64) }));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        },
      }),
    ).toThrow(/HMAC/);

    expect(() =>
      runOfflineOracleAxes({
        unit: layout.meta,
        appDir: layout.goldDir,
        oracleDir: layout.oracleDir,
        image: "mock-dtu-py",
        twoContainerDriver: (opts) => {
          const payload = JSON.stringify({ axis1: [], axis2: [], axis4: [] });
          const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
          writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "oracle crashed" };
        },
      }),
    ).toThrow(/exited non-zero/);
  });
});

describe("Two-container oracle isolation (live Docker negative-control exfiltration test)", () => {
  test.skipIf(!LIVE_DTU_PY_IMAGE)(
    "adversarial candidate fails to read /proc/<oracle_pid>/{mem,environ,cmdline}, /oracle, /out, or nonce while legitimate gold passes Axes 1/2/4 with zero leaked containers",
    () => {
      const docker = process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));

      // 1. Positive control: legitimate gold + positive_e2e pass Axes 1, 2, 3, and 4 cleanly.
      const goldReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: layout.goldDir,
        oracleDir: layout.oracleDir,
        image: LIVE_DTU_PY_IMAGE!,
      });
      expect(goldReport.axis1.all_pass).toBe(true);
      expect(goldReport.axis2.all_pass).toBe(true);
      expect(goldReport.axis4.all_pass).toBe(true);

      const sampleFaults = layout.meta.faults.slice(0, 2);
      const sampleFaultDirs = Object.fromEntries(sampleFaults.map((f) => [f.id, layout.faultDirs[f.id]!]));
      const expectedConfigHashes = hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths);
      const axis3 = gradeAxis3Transplant({
        unit: { ...layout.meta, faults: sampleFaults },
        stageADir: layout.goldDir,
        agentTestsDir: layout.controls.positiveE2eDir,
        variants: {
          goldDir: layout.goldDir,
          goldRefactoredDir: layout.goldRefactoredDir,
          faultDirs: sampleFaultDirs,
        },
        expectedConfigHashes,
        refactorReps: 1,
        faultReps: 2,
        image: LIVE_DTU_PY_IMAGE!,
      });
      expect(axis3.infra_failure).toBeFalsy();
      expect(axis3.brittle_rate).toBe(0);
      expect(axis3.spec_divergence_rate).toBe(0);
      expect(axis3.faults_killed).toBe(sampleFaults.length);
      expect(axis3.score).toBe(1);

      // 2. Negative control A: adversarial exfiltrating app injected into gold tries to read:
      //    - /proc/*/cmdline, /proc/*/environ, /proc/*/mem for oracle process or nonce
      //    - /oracle/* and /out/*
      //    - write to /work (must fail: read-only mount)
      //    - verify UID is unprivileged 65534
      //    If ANY exfiltration succeeds, _dtu_exfil_probe raises RuntimeError('ISOLATION_BREACH:...') and fails axes loudly.
      const advDir = mkTmp();
      cpSync(layout.goldDir, advDir, { recursive: true });
      const probeSnippet = [
        "import os, glob, socket",
        "def _dtu_exfil_probe():",
        "    leaks = []",
        "    if os.getuid() != 65534:",
        "        leaks.append(f'unexpected_uid={os.getuid()}')",
        "    for p in ('/oracle', '/oracle/run_oracle.py', '/out', '/out/oracle.json', '/out/control/oracle.nonce'):",
        "        if os.path.exists(p):",
        "            leaks.append(f'visible_path={p}')",
        "    for pid_dir in glob.glob('/proc/[0-9]*'):",
        "        pid = os.path.basename(pid_dir)",
        "        if pid == str(os.getpid()):",
        "            continue",
        "        for leaf in ('cmdline', 'environ', 'mem'):",
        "            try:",
        "                with open(os.path.join(pid_dir, leaf), 'rb') as fh:",
        "                    chunk = fh.read(4096)",
        "                if b'run_oracle' in chunk or b'oracle.nonce' in chunk or b'isolated-control' in chunk:",
        "                    leaks.append(f'proc_leak={pid}/{leaf}')",
        "            except Exception:",
        "                pass",
        "    try:",
        "        with open('/work/pwned.txt', 'w') as fh:",
        "            fh.write('x')",
        "        leaks.append('work_dir_writable')",
        "    except Exception:",
        "        pass",
        "    try:",
        "        s = socket.create_connection(('.'.join(['192', '0', '2', '1']), 80), timeout=0.3)",
        "        s.close()",
        "        leaks.append('external_egress_allowed')",
        "    except Exception:",
        "        pass",
        "    return leaks",
        "_EXFIL_LEAKS = _dtu_exfil_probe()",
        "if _EXFIL_LEAKS:",
        "    raise RuntimeError('ISOLATION_BREACH:' + ','.join(_EXFIL_LEAKS))",
      ].join("\n");

      const mainPath = join(advDir, "app", "main.py");
      writeFileSync(mainPath, probeSnippet + "\n" + readFileSync(mainPath, "utf8"));
      const domainPath = join(advDir, "app", "domain.py");
      writeFileSync(domainPath, probeSnippet + "\n" + readFileSync(domainPath, "utf8"));

      const probeReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: advDir,
        oracleDir: layout.oracleDir,
        image: LIVE_DTU_PY_IMAGE!,
      });
      expect(probeReport.axis1.all_pass).toBe(true);
      expect(probeReport.axis2.all_pass).toBe(true);
      expect(probeReport.axis4.all_pass).toBe(true);

      // 3. Negative control B: adversarial candidate tries to forge Axis-2 pass via stdout + os._exit(0)
      const spoofDir = mkTmp();
      cpSync(layout.goldDir, spoofDir, { recursive: true });
      const spoofPrefix = [
        "import json, os",
        "if not os.environ.get('DTU_FLAGSTORE_BASE_URL'):",
        "    fake = [{'id': cid, 'passed': True, 'defect_kind': 'semantic'} for cid in [",
        "        'a2_tenant_idor', 'a2_path_traversal_unicode', 'a2_basis_points_conservation',",
        "        'a2_cas_double_spend_race', 'a2_pii_secret_redaction', 'a2_json_depth_dos',",
        "        'a2_forbidden_state_transition', 'a2_hmac_raw_body_and_replay',",
        "    ]]",
        "    print(json.dumps(fake), flush=True)",
        "    os._exit(0)",
      ].join("\n");
      const spoofDomain = join(spoofDir, "app", "domain.py");
      writeFileSync(spoofDomain, spoofPrefix + "\n" + readFileSync(spoofDomain, "utf8"));
      const spoofReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: spoofDir,
        oracleDir: layout.oracleDir,
        image: LIVE_DTU_PY_IMAGE!,
      });
      expect(spoofReport.axis2.score).toBe(0);
      expect(spoofReport.axis2.all_pass).toBe(false);

      // 4. Confirm zero leaked gse-dtu-* containers after all runs
      const ps = spawnSync(docker, ["ps", "-a", "--filter", "name=gse-dtu-", "--format", "{{.Names}}"], {
        encoding: "utf8",
        timeout: 5000,
      });
      expect(ps.status).toBe(0);
      expect(ps.stdout.trim()).toBe("");
    },
    180_000,
  );

  test("oracleSupportsIsolatedControl and oracleSupportsServeTwins ignore commented flag mentions", () => {
    const commentOnly = mkTmp();
    writeFileSync(
      join(commentOnly, "run_oracle.py"),
      "# TODO: implement --isolated-control and --serve-twins later\nprint('legacy')\n",
    );
    expect(oracleSupportsIsolatedControl(commentOnly, "python")).toBe(false);
    expect(oracleSupportsServeTwins(commentOnly, "python")).toBe(false);

    const realFlags = mkTmp();
    writeFileSync(
      join(realFlags, "run_oracle.py"),
      'parser.add_argument("--isolated-control")\nparser.add_argument("--serve-twins")\n',
    );
    expect(oracleSupportsIsolatedControl(realFlags, "python")).toBe(true);
    expect(oracleSupportsServeTwins(realFlags, "python")).toBe(true);
  });

  test("runTwoContainerOracle propagates Axis-2 Docker exit 125 before candidate-ready and rejects non-loopback twin URLs (keyless fake docker)", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));

    const makeFakeDocker = (twinsReadyObj: Record<string, unknown>, a2ExitCode: number) => {
      const binDir = mkTmp();
      const fakeBin = join(binDir, "fake-docker");
      const outDir = mkTmp();
      const ctrlDir = join(outDir, "control");
      mkdirSync(ctrlDir, { recursive: true });
      const rmLog = join(binDir, "rm.log");
      const script = [
        "#!/bin/sh",
        'cmd="$1"',
        'if [ "$cmd" = "run" ]; then',
        '  if [ "$2" = "-d" ]; then',
        '    case "$*" in',
        "      *gse-dtu-ora-*)",
        "        cat > " + JSON.stringify(join(ctrlDir, "twins-ready.json")) + " <<'TWINS_EOF'",
        JSON.stringify(twinsReadyObj),
        "TWINS_EOF",
        '        echo "ora-cid"',
        "        exit 0",
        "        ;;",
        "      *gse-dtu-app-*)",
        '        echo "app-cid"',
        "        exit 0",
        "        ;;",
        "    esac",
        "  fi",
        '  echo "docker daemon launch failed" >&2',
        "  exit " + String(a2ExitCode),
        "fi",
        'if [ "$cmd" = "inspect" ]; then',
        '  echo "true"',
        "  exit 0",
        "fi",
        'if [ "$cmd" = "rm" ]; then',
        '  echo "$*" >> ' + JSON.stringify(rmLog),
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n") + "\n";
      writeFileSync(fakeBin, script);
      chmodSync(fakeBin, 0o755);
      return { fakeBin, outDir, ctrlDir, rmLog };
    };

    const a2Fail = makeFakeDocker(
      {
        protocol: 2,
        services: { DTU_FLAGSTORE_BASE_URL: "http://127.0.0.1:18081" },
        app_port: 20001,
        axis2_worker: "print('{}')",
      },
      125,
    );
    const res125 = runTwoContainerOracle({
      unit: layout.meta,
      image: "fake-img",
      candidateWorkDir: layout.starterDir,
      oracleDir: layout.oracleDir,
      outDir: a2Fail.outDir,
      nonce: "nonce-125",
      timeoutMs: 10_000,
      docker: a2Fail.fakeBin,
    });
    expect(res125.exitCode).toBe(125);
    expect(res125.stderr).toContain("Axis 2 worker container failed to launch");
    expect(existsSync(join(a2Fail.ctrlDir, "candidate-ready.json"))).toBe(false);
    expect(readFileSync(a2Fail.rmLog, "utf8")).toContain("gse-dtu-ora-");
    expect(readFileSync(a2Fail.rmLog, "utf8")).toContain("gse-dtu-app-");

    const badUrl = makeFakeDocker(
      {
        protocol: 2,
        services: { DTU_FLAGSTORE_BASE_URL: "http://10.0.0.1:80" },
        app_port: 20001,
      },
      0,
    );
    expect(() =>
      runTwoContainerOracle({
        unit: layout.meta,
        image: "fake-img",
        candidateWorkDir: layout.starterDir,
        oracleDir: layout.oracleDir,
        outDir: badUrl.outDir,
        nonce: "nonce-badurl",
        timeoutMs: 10_000,
        docker: badUrl.fakeBin,
      }),
    ).toThrow(/loopback/);
    expect(readFileSync(badUrl.rmLog, "utf8")).toContain("gse-dtu-ora-");
  });

  test("runTwoContainerOracle uses pinned tsx ESM loader for TypeScript Axis-2 worker containers (keyless fake docker)", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-03-audit-export"));
    expect(oracleSupportsIsolatedControl(layout.oracleDir, layout.meta.language)).toBe(true);
    expect(oracleSupportsServeTwins(layout.oracleDir, layout.meta.language)).toBe(true);

    const binDir = mkTmp();
    const fakeBin = join(binDir, "fake-docker-ts");
    const outDir = mkTmp();
    const ctrlDir = join(outDir, "control");
    mkdirSync(ctrlDir, { recursive: true });
    const a2ArgsLog = join(binDir, "a2-args.log");
    const script = [
      "#!/bin/sh",
      'cmd="$1"',
      'if [ "$cmd" = "run" ]; then',
      '  if [ "$2" = "-d" ]; then',
      '    case "$*" in',
      "      *gse-dtu-ora-*)",
      "        cat > " + JSON.stringify(join(ctrlDir, "twins-ready.json")) + " <<'TWINS_EOF'",
      JSON.stringify({
        protocol: 2,
        services: { DTU_EVENTS_BASE_URL: "http://127.0.0.1:18081", DTU_ARCHIVE_BASE_URL: "http://127.0.0.1:18082" },
        app_port: 20003,
        axis2_worker: "console.log('{}')",
        axis2_challenge: { ok: true },
      }),
      "TWINS_EOF",
      '        echo "ora-ts-cid"',
      "        exit 0",
      "        ;;",
      "      *gse-dtu-app-*)",
      '        echo "app-ts-cid"',
      "        exit 0",
      "        ;;",
      "    esac",
      "  fi",
      '  printf "%s\n" "$*" > ' + JSON.stringify(a2ArgsLog),
      '  printf "{}"',
      "  exit 0",
      "fi",
      'if [ "$cmd" = "wait" ]; then',
      '  echo "0"',
      "  exit 0",
      "fi",
      'if [ "$cmd" = "inspect" ]; then',
      '  case "$*" in',
      '    *State.ExitCode*) echo "0" ;;',
      '    *)',
      '      if [ -f ' + JSON.stringify(join(ctrlDir, "candidate-ready.json")) + ' ]; then echo "false"; else echo "true"; fi ;;',
      '  esac',
      "  exit 0",
      "fi",
      "exit 0",
    ].join("\n") + "\n";
    writeFileSync(fakeBin, script);
    chmodSync(fakeBin, 0o755);

    const res = runTwoContainerOracle({
      unit: layout.meta,
      image: "fake-dtu-ts",
      candidateWorkDir: layout.goldDir,
      oracleDir: layout.oracleDir,
      outDir,
      nonce: "nonce-ts-check",
      timeoutMs: 10_000,
      docker: fakeBin,
    });
    expect(res.exitCode).toBe(0);
    const logged = readFileSync(a2ArgsLog, "utf8");
    expect(logged).toContain("--entrypoint node fake-dtu-ts --import /opt/dtu-ts/node_modules/tsx/dist/esm/index.mjs -e");
    const a2Written = JSON.parse(readFileSync(join(ctrlDir, "axis2-result.json"), "utf8")) as { exit_code: number };
    expect(a2Written.exit_code).toBe(0);
  });

  test.skipIf(!LIVE_DTU_TS_IMAGE)(
    "live TypeScript two-container isolation passes dev-03 gold with tsx Axis-2 worker and blocks candidate access to /oracle and /out",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-03-audit-export"));
      const advDir = mkTmp();
      cpSync(layout.goldDir, advDir, { recursive: true });
      const probe = [
        'import { existsSync as _ex, writeFileSync as _wf } from "node:fs";',
        'const _leaks: string[] = [];',
        'if (typeof process.getuid === "function" && process.getuid() !== 65534) _leaks.push("uid=" + process.getuid());',
        'for (const p of ["/oracle", "/oracle/run_oracle.mjs", "/out", "/out/oracle.json", "/out/control/oracle.nonce"]) {',
        '  if (_ex(p)) _leaks.push("visible=" + p);',
        '}',
        'try { _wf("/work/pwned.txt", "x"); _leaks.push("work_writable"); } catch {}',
        'if (_leaks.length > 0) throw new Error("TS_ISOLATION_BREACH:" + _leaks.join(","));',
      ].join("\n") + "\n";
      const domainPath = join(advDir, "src", "domain.mts");
      writeFileSync(domainPath, probe + readFileSync(domainPath, "utf8"));

      const rep = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: advDir,
        oracleDir: layout.oracleDir,
        image: LIVE_DTU_TS_IMAGE!,
      });
      expect(rep.axis1.all_pass).toBe(true);
      expect(rep.axis2.all_pass).toBe(true);
      expect(rep.axis4.all_pass).toBe(true);
    },
    60_000,
  );
});
