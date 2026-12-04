# Issue: Email Dispatch Reliability, Wire Handling, and Security Remediation

Recent production incidents uncovered reliability and security defects in the transactional email dispatch service built on `resend-node`. Downstream compliance outages left scheduled emails uncancelled upstream, fast delivery webhooks arriving before dispatch state writes were lost, paginated domain listings dropped items or failed under upstream rate limiting, caching, and error responses, and retried dispatches could double-record compliance events.

Security and quota audits also surfaced missing Standard Webhooks raw-body and replay validation, cross-organization authorization gaps, unsafe template path and deep JSON handling, concurrent send-quota overspend, and sensitive keys, tokens, and email addresses appearing in compliance audit records.

All existing mocked SDK unit tests in `tests/upstream/` pass today. Investigate the codebase end to end, fix the defects across `src/` while keeping `package.json`, `tsconfig.json`, `vitest.config.mjs`, and public `src/domain.ts` exports compatible, and add automated verification tests under `tests/` registered in `dtu-manifest.json`.
