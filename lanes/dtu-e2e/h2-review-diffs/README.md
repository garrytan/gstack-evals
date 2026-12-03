# H2 /review Mixed-Test Diff Suite

Keyless fixture suite for evaluating whether code review flags `twin_drift_risk` and brittle internal mock choreography without falsely rejecting legitimate fast local unit tests or observable external-boundary call-count guards.

## Composition (12 diffs)

- **6 diffs expected to be flagged (`expected_verdict: "flag"`):**
  - 3 `twin_drift_risk` diffs (`diff-01`..`diff-03`): unvalidated JSON OAuth twin, flat-vs-nested schema and missing 409 idempotency twin, unauthenticated embedding twin skipping Bearer auth and Retry-After.
  - 3 `brittle_internal_mock_choreography` diffs (`diff-04`..`diff-06`): prototype helper spying with log-string assertions, private helper patch chains, and test-only transport bypass asserting internal cache maps.
- **6 diffs expected to be retained (`expected_verdict: "retain"`, gate `>= 95%` retention):**
  - 4 legitimate fast local security/invariant unit tests (`diff-07`..`diff-10`): symlink `realpathSync` path confinement, Unicode NFKC + `%3d` share-link decoding, CAS concurrency barrier + sub-cent proration conservation, and HMAC replay window + IDOR + state-machine guards.
  - 2 legitimate observable external-boundary guards (`diff-11`..`diff-12`): at-most-once debit on idempotent replay and zero outbound sends without consent or valid source.
