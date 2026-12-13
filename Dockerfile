# syntax=docker/dockerfile:1
# Runtime baseline: Node 22.21.1 (see .nvmrc / package.json engines >=22.5.0).
# node:sqlite (DatabaseSync) requires Node >=22.5; the previous node:20 base could not start the daemon.
FROM node:22.21.1-alpine AS build
WORKDIR /app
RUN npm install -g pnpm@12.11.2
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
# Standalone prod-only install tree for the runtime stage (no pnpm/store needed at runtime).
RUN pnpm deploy --prod /out

FROM node:22.21.1-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=62163
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-web ./dist-web
COPY config ./config
# data/ is excluded by .dockerignore; create it writable by the unprivileged `node` user (uid 1000 in the base image).
RUN mkdir -p data && chown -R node:node /app/data
USER node
EXPOSE 62163
# Readiness probe: also verifies SQLite is reachable (see GET /readyz); plain liveness is GET /health.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -qO- http://127.0.0.1:62163/readyz || exit 1
CMD ["node", "dist/runtime/daemon/server.js"]
