# Incident Report: Feature Toggle Rollout Reliability & Isolation

After deploying the Unleash feature toggle control service in front of our multi-environment Unleash API and telemetry sink, on-call engineers observed truncated feature listings, upstream throttling and cache contamination issues, rollouts left unrolled-back after downstream delivery failures, dropped telemetry confirmation callbacks arriving out of order, and duplicate telemetry dispatches under retries.

Security and accuracy audits also reported cross-environment toggle evaluation, broken sub-percent canary rollouts, concurrent exposure-quota overspend, unredacted credentials and email addresses in evaluation audits, forged or replayed telemetry webhooks slipping through, and missing input/lifecycle validation.

All existing mocked unit tests under `tests/upstream/` pass today. Trace the full paths across the vendored Unleash SDK, HTTP service, and `src/domain.ts`, fix the underlying root causes while keeping locked config files (`package.json`, `tsconfig.json`, `vitest.config.mjs`) and public exports compatible, and add thorough automated tests under `tests/` listed in `dtu-manifest.json`.
