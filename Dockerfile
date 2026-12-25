# SPDX-License-Identifier: Apache-2.0
# One image with the Node control plane, the C media worker, and ffmpeg.

ARG NODE_VERSION=22

# --- C media worker ---
FROM debian:bookworm-slim AS native
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential cmake pkg-config libssl-dev libsrtp2-dev libuv1-dev \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY native/sfu-worker native/sfu-worker
RUN cmake -S native/sfu-worker -B build/native -DCMAKE_BUILD_TYPE=Release \
  && cmake --build build/native -j \
  && ctest --test-dir build/native --output-on-failure

# --- Node dependencies ---
FROM node:${NODE_VERSION}-bookworm-slim AS deps
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/only-pnpm.js scripts/only-pnpm.js
COPY apps/signaling/package.json apps/signaling/package.json
COPY apps/egress/package.json apps/egress/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN pnpm install --frozen-lockfile --prod

# --- runtime ---
FROM node:${NODE_VERSION}-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends libssl3 libsrtp2-1 libuv1 ffmpeg \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app ./
# Named one by one rather than `COPY apps apps`: the control plane creates containers and must
# never be inside one it created, and that guarantee belongs here, in the image it applies to,
# rather than in a .dockerignore that a second build context could quietly drop.
COPY apps/signaling apps/signaling
COPY apps/egress apps/egress
COPY apps/web apps/web
COPY packages packages
COPY --from=native /src/build/native/sfu-worker build/native/sfu-worker
RUN mkdir -p data recordings && chown -R node:node data recordings
USER node

ENV NODE_ENV=production \
  SIGNALING_HOST=0.0.0.0 \
  SIGNALING_PORT=7880 \
  MEDIA_BIND_IP=0.0.0.0 \
  MEDIA_PORT_BASE=40000
EXPOSE 7880/tcp
VOLUME ["/app/data", "/app/recordings"]
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SIGNALING_PORT || 7880) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "apps/signaling/src/main.ts"]
