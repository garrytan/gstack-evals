// What this lane runs, pinned. No task text, patch or test from either benchmark is in this repo.
export const SENIOR = {
  id: "senior-swe-bench-v2026.06",
  repo: "https://github.com/snorkel-ai/senior-swe-bench-v2026.06",
  commit: "147e0dfc0526423de3aafa4180e67367875db00c",
  tasks: 50,
} as const;

export const MERGEREADY = {
  id: "mergeready-bench-public",
  dataset: "relai-ai/mergeready-bench",
  revision: "b0fadc3b7eb76b234ed4340142f8778de7b06458",
  tasks: 10,
} as const;

/** The models each benchmark grades with by default. The runner refuses any other model in a grading session. */
export const GRADER_MODELS = ["claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-opus-5-5"] as const;
/** The model under test, and the small model Claude Code calls for its own housekeeping. */
export const AGENT_MODELS = ["claude-opus-5-6", "claude-haiku-5-5", "claude-haiku-4-5-20251001"] as const;

/** Package registries the graders may reach, after the attempt is over. Code hosts are not on it. */
export const GRADING_HOSTS = [
  "pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "registry.yarnpkg.com", "hex.pm", "repo.hex.pm", "builds.hex.pm",
  "crates.io", "index.crates.io", "static.crates.io", "static.rust-lang.org", "proxy.golang.org", "sum.golang.org",
  "releases.astral.sh", "openaipublic.blob.core.windows.net", "data.iana.org",
  "nodejs.org", "deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com",
] as const;

/** Repositories that some test setups fetch from GitHub while they grade. The proxy opens these paths and nothing else there, so never a project under test. */
export const GRADING_REPOS = ["uNetworking/uWebSockets.js", "PostHog/infi.clickhouse_orm", "paperless-ngx/builder", "astral-sh/python-build-standalone", "vercel/app-playground", "dbt-labs/dbt"] as const;
/** GitHub's own hosts. The last two serve release files, by signed addresses that only an open repository's page hands out. */
export const REPO_HOSTS = ["github.com", "codeload.github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"] as const;

/** Snorkel's published rule for a tasteful solve (senior-swe-bench.snorkel.ai, read 2026-12-26). */
export const TASTEFUL = { rubricAbove: 0.5, bloatBelow: 2, practiceAbove: 2, tasteAbove: 2 } as const;
