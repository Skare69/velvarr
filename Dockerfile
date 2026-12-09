# Velvarr container: multi-stage, reproducible, secrets only at runtime.
# Build needs no VELVARR_* secrets; .dockerignore keeps .env* out of the context entirely.

# Install stage: Bun 1.4.5 with the frozen lockfile produces node_modules for the Node build.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# Build stage: Next standalone output compiled by the pinned node image (version tracks the FROM lines). No env secrets required.
FROM node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN ./node_modules/.bin/next build

# Runtime stage: non-root, writable /data only, loopback-published port via compose.
FROM node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=6699 \
    VELVARR_DATA_DIR=/data
# The image-owned /data gives a first-use named volume velvarr ownership in compose.
RUN groupadd --system --gid 10001 velvarr \
 && useradd --system --uid 10001 --gid velvarr --home-dir /app --shell /usr/sbin/nologin velvarr \
 && mkdir -p /data \
 && chown velvarr:velvarr /data
# Code stays root-owned and world-readable so app-level code execution cannot
# rewrite it; the runtime user may write only /data. The chown/chmod layer is
# the guarantee: CI run 38302845703 found 1125 writable paths under
# /app/node_modules in the built image (next/dist, sharp, react, ...) even
# though every Dockerfile hop models out to root-owned 644/755, so ownership
# and write bits are forced here instead of trusted from the build stage.
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
RUN chown -R root:root /app && chmod -R go-w /app
USER velvarr
EXPOSE 6699
VOLUME /data
# /api/status reads storage: with a /data the runtime user cannot open it
# answers 500, so the container goes unhealthy. /api/health is static 200.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:6699/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.js"]
