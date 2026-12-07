# syntax=docker/dockerfile:1

# ---- Stage 1: compile TypeScript (needs dev dependencies like tsc) ----
FROM node:24-alpine AS build
WORKDIR /app

# Copy only the dependency manifests first. Docker caches each step, so
# `npm ci` reruns only when dependencies change, not on every code edit.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- Stage 2: the image that actually runs ----
# Starts fresh: no TypeScript compiler, no test tools, no source files.
# Smaller image, and less code an attacker could use.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# Don't run as root: if the app is ever compromised, the attacker gets an
# unprivileged user inside the container, not root.
USER node

EXPOSE 3000

# Docker (and docker compose --wait) uses this to know the app is ready.
# /health also checks the database, so "healthy" means it can serve requests.
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=5 \
  CMD node -e "fetch('http://localhost:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec form (a JSON array) runs node directly as the main process, so it
# receives SIGTERM from `docker stop` and server.ts shuts down gracefully.
# `npm start` would sit in between and not pass the signal on reliably.
CMD ["node", "dist/server.js"]
