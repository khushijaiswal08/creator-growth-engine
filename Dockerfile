# Creator Setu image for the company Droplet, served at https://erp.ridhiblockprint.info/setu
# Server files: droplet/ (droplet/README.md has the order of work). Build context: this folder.
#
#   docker build --build-arg NEXT_PUBLIC_BASE_PATH=/setu -t creator-setu .
#
# The image holds NO secrets. Every key (database, Auth.js, Amazon, Meta, Dropbox, ...) is read when the app runs, from
# /opt/setu/.env on the Droplet. Netlify does not use this file: it keeps building with `pnpm build` (netlify.toml).
#
# Base: node:22-bookworm-slim. 22 is the Node version Netlify runs today (netlify.toml), so the Droplet runs the same
# Node as the live site. Debian bookworm ships OpenSSL 3.0, which matches Prisma's "debian-openssl-3.0.x" engine.
# Not alpine: Prisma would need a different (musl) engine there.
#
# Size: about 350 MB on disk (about 120 MB to download). Only the "standalone" server is copied into the final image:
# no .next/cache (the build cache), no devDependencies, no source code.

# ---- 1. Build ----
FROM node:22-bookworm-slim AS build
# openssl: Prisma checks the OpenSSL version to pick its engine. ca-certificates: pnpm downloads over HTTPS
# (one package, xlsx, comes from cdn.sheetjs.com).
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# pnpm at exactly the version in package.json ("packageManager": "pnpm@12.8.1"). A fresh corepack first, so its
# signing keys are current.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY prisma ./prisma
RUN corepack install && pnpm install --frozen-lockfile

COPY . .

# Build settings. None of these is a secret.
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_OUTPUT_STANDALONE=1
# The sub-path the app lives under. Empty by default (served at the root of its own address, as on Netlify);
# the Droplet build passes --build-arg NEXT_PUBLIC_BASE_PATH=/setu.
ARG NEXT_PUBLIC_BASE_PATH=""
ENV NEXT_PUBLIC_BASE_PATH=${NEXT_PUBLIC_BASE_PATH}
# next.config.ts writes the team's time zone into the pages at BUILD time (dates must read the same on the server and
# in the browser). Setting it only in .env would be too late. Keep it the same as APP_TIME_ZONE in /opt/setu/.env.
ARG APP_TIME_ZONE=Asia/Kolkata
ENV APP_TIME_ZONE=${APP_TIME_ZONE}

RUN pnpm build

# Make sure the Prisma engine for this Linux made it into the standalone server. With pnpm, Next's file tracing
# normally finds it; if not, copy the generated client folders in, and stop the build if it is still missing.
RUN set -eu; \
    engine=libquery_engine-debian-openssl-3.0.x.so.node; \
    if ! find .next/standalone -name "$engine" | grep -q .; then \
      find node_modules/.pnpm -path '*/node_modules/.prisma/client' -type d | while read -r dir; do \
        mkdir -p ".next/standalone/$dir" && cp -r "$dir/." ".next/standalone/$dir/"; \
      done; \
    fi; \
    find .next/standalone -name "$engine" | grep -q . || { echo "Prisma engine $engine is missing from the build"; exit 1; }; \
    rm -rf .next/standalone/.next/cache

# ---- 2. Runtime ----
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 setu
WORKDIR /app

ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 TZ=UTC
# The sub-path must also be known when the app RUNS, not only when it is built (Flowmerce found this on the Droplet on
# 2 Dec 2026: without it the health address is sent to the sign-in page and the container never turns healthy).
ARG NEXT_PUBLIC_BASE_PATH=""
ENV NEXT_PUBLIC_BASE_PATH=${NEXT_PUBLIC_BASE_PATH}
ARG APP_TIME_ZONE=Asia/Kolkata
ENV APP_TIME_ZONE=${APP_TIME_ZONE}

# The standalone server (server.js and only the node_modules it uses), the static files and public/.
# Owned by root, so the app (which runs as "setu") can read its own files but never change them. The one folder it may
# write to is .next/cache (Next keeps short-lived page data there; the app does not need it, but Next tries).
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# The schema and migrations, only so migrations can be run by hand from this image (droplet/README.md,
# "Database changes"). The app never changes the database structure when it starts.
COPY --from=build /app/prisma/schema.prisma ./prisma/schema.prisma
COPY --from=build /app/prisma/migrations ./prisma/migrations
RUN mkdir -p .next/cache && chown setu:setu .next/cache

USER setu
EXPOSE 3000
# /health answers 200 when the app and the database are up (503 when the database is not). No curl in the image,
# so Node asks.
HEALTHCHECK --interval=30s --timeout=8s --start-period=60s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000' + (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.js"]
