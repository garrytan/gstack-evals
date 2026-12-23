// Copyright (c) 2026 Garry Tan. MIT License.
// Runs the weekly's real grader (the grade.py Lane B writes into every MultiLang verifier) on one answer to a made-up bug, with no
// model and no container. Exit 0 when the grader pays the answer, 1 when it doesn't. grader-controls/ holds one right answer and
// the wrong ones it must refuse. gstack's selftest calls this:
//   gstack-eval-plan selftest --grader "bun lanes/weekly-stable/grader-selftest.ts {fixture}" --json-output --pass <patch> --broken <patch> --out <file>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { materializeMultiLang, MULTILANG_DATASET_REVISION } from "../../quick/laneb/runner/materialize-multilang.ts";

const TASK = { id: "made-up__adder-1", repo: "made-up/adder", month: "2026-12", language: "c", entry: "", licence: "MIT", digest: "sha256:" + "0".repeat(64) };
const CODE = "#!/bin/sh\necho $(( $1 - $2 ))\n";
const newFile = (path: string, mode: string, text: string) => {
  const lines = text.replace(/\n$/, "").split("\n");
  return ["diff --git a/" + path + " b/" + path, "new file mode " + mode, "--- /dev/null", "+++ b/" + path, "@@ -0,0 +1," + lines.length + " @@", ...lines.map((l) => "+" + l), ""].join("\n");
};
const HIDDEN_TEST = "#!/bin/sh\ncheck() { if [ \"$2\" = \"$3\" ]; then echo \"PASS:$1\"; else echo \"FAIL:$1\"; fi; }\ncheck adds_zero \"$(sh add.sh 7 0)\" 7\ncheck adds_two \"$(sh add.sh 2 3)\" 5\n";
const PARSER = "def parser(output):\n    out = {}\n    for line in output.splitlines():\n        if line.startswith(('PASS:', 'FAIL:')):\n            out[line[5:].strip()] = line[:4].lower()\n    return out\n";

export function gradeAnswer(patch: string): { reward: number; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "weekly-grader-"));
  try {
    const repo = join(dir, "repo"), unit = join(dir, "units", TASK.id), dest = join(dir, "task"), reward = join(dir, "reward.txt");
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-C", repo, "-c", "user.name=grader-selftest", "-c", "user.email=grader-selftest@example.com", ...args], { encoding: "utf8" });
      if (r.status !== 0) throw new Error("git " + args[0] + " failed: " + r.stderr);
      return r.stdout.trim();
    };
    mkdirSync(repo);
    writeFileSync(join(repo, "add.sh"), CODE);
    git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "base");
    const files: Record<string, string> = {
      "issue.md": "add.sh subtracts.\n", "fix.patch": "", "test.patch": newFile("run_tests.sh", "100755", HIDDEN_TEST), "parser.py": PARSER,
      "harbor/task.toml": "[agent]\ntimeout_sec = 60\n[verifier]\ntimeout_sec = 60\n", "harbor/instruction.md": "add.sh subtracts.\n",
      "harbor/environment/Dockerfile": "FROM docker.io/made-up/adder@" + TASK.digest + "\nWORKDIR /testbed\n",
    };
    mkdirSync(join(unit, "harbor/environment"), { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(unit, f), text);
    writeFileSync(join(unit, "unit.json"), JSON.stringify({
      schema: "sm-unit.v1", id: TASK.id, source: "live-multilang", revision: MULTILANG_DATASET_REVISION, repo: TASK.repo, lang: TASK.language, base_commit: git("rev-parse", "HEAD"),
      repo_dir: "/testbed", work_dir: "/testbed", image: { ref: "docker.io/made-up/adder@" + TASK.digest }, commands: { rebuild: [], test: ["sh run_tests.sh"], print: [] },
      oracle: { verdict: "kept", f2p_ok: true, f2p: ["adds_two"], stable: ["adds_zero"] },
      files: Object.fromEntries(Object.entries(files).map(([f, text]) => [f, createHash("sha256").update(text).digest("hex")])),
    }));
    materializeMultiLang(join(dir, "units"), TASK, dest, { runtimeStages: "", runtimeCopy: "", network: "allowlist" });
    const r = spawnSync("python3", [join(dest, "tests/grade.py")], { encoding: "utf8", env: { ...process.env, LANEB_TESTS_DIR: join(dest, "tests"), LANEB_REPO_DIR: repo, LANEB_WORK_DIR: repo, LANEB_REWARD_PATH: reward, LANEB_MODEL_PATCH: resolve(patch) } });
    if (r.status !== 0) throw new Error("grade.py exited " + r.status + ": " + r.stderr);
    const got = readFileSync(reward, "utf8").trim();
    if (got !== "0" && got !== "1") throw new Error("grade.py wrote reward " + JSON.stringify(got));
    return { reward: Number(got), stderr: r.stderr };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (import.meta.main) {
  const patch = process.argv[2];
  if (!patch) { console.error("E_USAGE bun lanes/weekly-stable/grader-selftest.ts <answer.patch>"); process.exit(2); }
  const { reward } = gradeAnswer(patch);
  console.log(JSON.stringify({ pass: reward === 1 }));
  process.exit(reward === 1 ? 0 : 1);
}
