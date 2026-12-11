# Backend image.
#
# Build context is this directory — the backend is a self-contained project and
# the image needs nothing from the frontend:
#
#   docker build -t docchat-backend ./backend
#
# Two stages. The builder installs every dependency and compiles TypeScript; the
# runtime carries only production dependencies, the compiled output and the SQL
# migrations. Nothing in the final image can rebuild itself, which is the point:
# what runs is exactly what was compiled.

# ---------- builder ----------
FROM node:22-bookworm-slim AS builder
WORKDIR /app

ENV NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# Manifests first. Dependencies change far less often than source, so this
# layer is reused across most builds.
COPY package.json package-lock.json ./

# --ignore-scripts: no dependency gets to run an arbitrary install hook during
# the build. None of ours needs one.
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

# Drop devDependencies in place. The resulting tree is what the runtime copies.
RUN npm prune --omit=dev --ignore-scripts

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    API_PORT=4000 \
    STORAGE_DIR=/data/storage

# The uploads directory is owned by the unprivileged user the process runs as.
# Documents are the most sensitive thing this service holds; it has no reason to
# run as root.
RUN mkdir -p /data/storage && chown -R node:node /data

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/dist ./dist
# Migrations are read from disk at boot, resolved relative to dist/db — so this
# path has to mirror the source layout exactly.
COPY --chown=node:node migrations ./migrations

USER node
EXPOSE 4000

# No shell wrapper: signals reach node directly, so `docker stop` triggers the
# server's own graceful shutdown (drain requests, finish the in-flight job).
CMD ["node", "dist/server.js"]
