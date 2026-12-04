# Lane-scoped offline Python 3.12 image for dtu-e2e real-OSS fixtures.
# Extends the pinned host-CLI and dtu-py dependency set with frozen dependencies for
# vendored real-OSS Python repositories (PagerDuty/python-pagerduty, replicate/replicate-python).
# Every FROM digest, URL checksum, and direct package version is pinned so builds stay reproducible and trials run offline.
FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS bun

FROM python:3.12-bookworm@sha256:5f0cc9bc924d72614831d2b1575de5d7c4114609a0d42ca60dfc2f0abca10dd6 AS dtu-real-oss-py
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx \
 && mkdir -p /home/agent /work \
 && chmod 1777 /home/agent /work
ADD --checksum=sha256:c6b690e52ba2d038c4c8d2566b2ec35acef4995c4321f7d57fa464a7088c2b78 https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.314.tgz /tmp/claude-code.tgz
RUN tar -xzf /tmp/claude-code.tgz -C /tmp package/claude \
 && install -m 0755 /tmp/package/claude /usr/local/bin/claude \
 && rm -rf /tmp/claude-code.tgz /tmp/package \
 && claude --version
ADD --checksum=sha256:cbc00a26d3d0e2ceefc4be8891f8a81ef1e349b3b175bc0ae308762bc001fd93 https://registry.npmjs.org/@openai/codex/-/codex-0.166.0-linux-x64.tgz /tmp/codex.tgz
RUN tar -xzf /tmp/codex.tgz -C /tmp package/vendor/x86_64-unknown-linux-musl/bin \
 && install -m 0755 /tmp/package/vendor/x86_64-unknown-linux-musl/bin/* /usr/local/bin/ \
 && rm -rf /tmp/codex.tgz /tmp/package \
 && codex --version \
 && codex-code-mode-host --help >/dev/null
ADD --checksum=sha256:67c4bccce8e6c3a2b9ae0e586750e0efac7e0b8cd85e6b4734ad474317d2cc32 https://registry.npmjs.org/@openai/codex/-/codex-0.170.0-linux-x64.tgz /tmp/codex-0.170.0.tgz
RUN mkdir -p /opt/codex-0.170.0 \
 && tar -xzf /tmp/codex-0.170.0.tgz -C /opt/codex-0.170.0 --strip-components=3 package/vendor/x86_64-unknown-linux-musl \
 && rm /tmp/codex-0.170.0.tgz \
 && echo "880819aab735adcf16f36cd628940b9f1e652a36c01d10a5d32f83cc84902971  /opt/codex-0.170.0/bin/codex" | sha256sum -c - \
 && /opt/codex-0.170.0/bin/codex --version \
 && test "$(/opt/codex-0.170.0/bin/codex --version)" = "codex-cli 0.170.0" \
 && /opt/codex-0.170.0/bin/codex-code-mode-host --help >/dev/null
RUN pip install --no-cache-dir \
    fastapi==0.165.0 \
    uvicorn==0.55.0 \
    pytest==9.2.0 \
    httpx==0.29.0 \
    httpx2==2.17.1 \
    respx==0.23.1 \
    pydantic==2.14.4 \
    packaging==26.4 \
    pytest-asyncio==1.5.0 \
 && python3 -c "import fastapi, uvicorn, pytest, httpx, httpx2, respx, pydantic, packaging, pytest_asyncio; print('dtu-real-oss-py ok')"
ENV HOME=/home/agent LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1
WORKDIR /work
