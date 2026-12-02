# Lane-scoped Node 24 / TypeScript image for the dtu-e2e benchmark category.
# Extends the pinned host-CLI layer (matching docker/host-cli.json) without modifying docker/trial.Dockerfile.
# Standardizes TypeScript units on Vitest 2.x (bun:test is not used in TS units) for uniform serial JUnit output.
FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS bun

FROM node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f AS dtu-ts
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx \
 && mkdir -p /home/agent /work /opt/dtu-ts \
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
RUN npm install --prefix=/opt/dtu-ts --no-save --no-audit --no-fund \
    hono@4.13.23 \
    @hono/node-server@2.1.11 \
    vitest@2.1.9 \
    msw@2.15.0 \
    supertest@7.3.2 \
    @types/supertest@7.2.1 \
    typescript@5.8.3 \
    tsx@4.23.15 \
 && ln -s /opt/dtu-ts/node_modules /node_modules \
 && /opt/dtu-ts/node_modules/.bin/vitest --version \
 && node -e "import('hono').then(() => console.log('dtu-ts ok'))"
ENV HOME=/home/agent LANG=C.UTF-8 NODE_PATH=/opt/dtu-ts/node_modules PATH=/opt/dtu-ts/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /work
