# Issue #418: Prediction Orchestration Reliability & Workspace Security

Staging rollouts of the multi-workspace prediction orchestration service built on top of the `replicate` Python SDK surfaced several reliability and security failures under real upstream traffic. When the downstream callback sink failed, upstream predictions were left running instead of being canceled; fast completion webhooks arriving ahead of synchronous job registration were dropped; and prediction listing broke or lost pages under pagination, rate limits, conditional caching, and malformed upstream responses.

A security and billing audit also found gaps in Standard Webhooks raw-body verification and replay protection, workspace ownership enforcement, artifact path validation, payload depth and job lifecycle guards, concurrent compute-credit accounting, and audit log redaction.

All existing mocked SDK unit tests in `tests/` pass today. Investigate the full request lifecycle across the `replicate` client, pagination, webhook, service, and domain modules, fix the root causes while keeping `pyproject.toml` and the frozen `replicate/domain.py` exports intact, and add comprehensive automated tests under `tests/` listed in `dtu-manifest.json`.
