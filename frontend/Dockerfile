# Frontend image.
#
# Build context is this directory. The frontend needs no backend source — it
# only needs the backend's URL:
#
#   docker build --build-arg NEXT_PUBLIC_API_BASE_URL=http://localhost:4000 \
#     -t docchat-frontend ./frontend
#
# Uses Next.js `output: "standalone"`, which traces the modules the server
# actually imports and emits a self-contained bundle. The runtime stage copies
# that bundle and nothing else — no node_modules, no source.

# ---------- builder ----------
FROM node:22-bookworm-slim AS builder
WORKDIR /app

ENV NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json next.config.ts postcss.config.mjs ./
COPY src ./src
COPY public ./public

# The API base URL is read by the browser, so it is baked in at build time. A
# different deployment target means a different build — correct for a public
# value, and it keeps the client bundle free of runtime config lookups.
ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL}

RUN npm run build

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public

USER node
EXPOSE 3000

CMD ["node", "server.js"]
