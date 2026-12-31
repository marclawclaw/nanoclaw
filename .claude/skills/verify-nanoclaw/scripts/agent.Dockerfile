# syntax=docker/dockerfile:1.7
# Slim agent image for verification: the agent-runner's locked deps, Bun and
# Claude Code, without Chromium, agent-browser or OpenCode. Build context is the
# target's container/ directory. Use `launch --image <ref>` to run the real one.
FROM node:22-slim
ARG BUN_VERSION
ARG CLAUDE_CODE_VERSION
ARG AGENT_RUNNER_LOCK_SHA256
WORKDIR /app
COPY agent-runner/package.json agent-runner/bun.lock ./
RUN --mount=type=secret,id=ca,target=/run/ca.pem,required=false \
    if [ -f /run/ca.pem ]; then export NODE_EXTRA_CA_CERTS=/run/ca.pem; fi; \
    npm install -g --no-fund --no-audit "bun@${BUN_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && bun install --frozen-lockfile \
 && mkdir -p /pnpm && ln -sf "$(command -v claude)" /pnpm/claude && /pnpm/claude --version
RUN printf '#!/bin/sh\nexec bun /app/src/cli/ncl.ts "$@"\n' > /usr/local/bin/ncl && chmod +x /usr/local/bin/ncl
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh && mkdir -p /workspace/group /workspace/extra \
 && chown -R node:node /workspace && chmod 777 /home/node
USER node
WORKDIR /workspace/group
ENTRYPOINT ["/app/entrypoint.sh"]
LABEL dev.nanoclaw.agent-runner-lock-sha256="${AGENT_RUNNER_LOCK_SHA256}"
