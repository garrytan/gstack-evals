# The weekly's Opus wing runtime stages: quick/laneb/runner/runtime-stages.Dockerfile with the Claude Code release that knows
# Claude Opus 5.6 (pre-run change 12), its tarball checked by sha256.
FROM node:24-bookworm-slim AS laneb-claude
RUN cd /tmp && npm pack @anthropic-ai/claude-code-linux-x64@2.1.354 >/dev/null 2>&1 \
 && echo "2dd8426ef50205ebc6eb8a25aba040b7cce497760573a0dc6c78e39b036030e2  anthropic-ai-claude-code-linux-x64-2.1.354.tgz" | sha256sum -c - \
 && tar xzf anthropic-ai-claude-code-linux-x64-2.1.354.tgz && install -m 0755 package/claude /usr/local/bin/claude
FROM oven/bun:1.4.4-debian AS laneb-bun
