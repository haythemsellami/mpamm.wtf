# syntax=docker/dockerfile:1
#
# Single-service image: one Bun process serves the REST/WS API AND the built
# frontend (same origin), so the SPA's relative /api + /stream URLs just work.
# Pinned to the newest stable Bun (1.4.5) that ships `bun check/lint/fmt`.

# ── build: install workspace deps + build the frontend ──────────────────────
FROM oven/bun:1.4.5-alpine AS build
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/
# the root `overrides` points ws at this local shim (native WebSocket), so it must exist at install time
COPY shims ./shims
RUN bun install --frozen-lockfile
COPY shared ./shared
COPY server ./server
COPY web ./web
RUN bun run --filter web build

# ── runtime: serve API/WS + the built frontend (Bun runs the TS directly) ────
FROM oven/bun:1.4.5-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV WEB_DIST=/app/web/dist
ENV DB_PATH=/data/mpamm.db
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json /app/bun.lock /app/tsconfig.base.json ./
COPY --from=build /app/shared ./shared
COPY --from=build /app/server ./server
COPY --from=build /app/web/package.json ./web/package.json
COPY --from=build /app/web/dist ./web/dist
# SQLite history persists at /data — mount a volume there (Railway Volume, or
# `docker run -v mpamm-data:/data`). No VOLUME instruction: Railway's builder
# rejects it, and `-v` works without it.
EXPOSE 8787
# Railway (and most PaaS) inject $PORT; map it to API_PORT (8787 locally).
# exec: bun replaces sh so SIGTERM reaches shutdown() (a `bun run --filter` wrapper does not forward it).
# --smol: Bun ignores NODE_OPTIONS heap caps. --env-file tolerates a missing .env.
CMD ["sh", "-c", "cd server && API_PORT=${PORT:-8787} exec bun --smol --env-file=../.env src/index.ts"]
