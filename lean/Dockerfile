# syntax=docker/dockerfile:1
FROM rust:1.90-slim-bookworm AS dispatcher
WORKDIR /work
COPY lean/dispatcher/ ./
RUN cargo build --locked --release

FROM rust:1.90-slim-bookworm AS gateway
WORKDIR /work
COPY lean/gateway/ ./
RUN cargo build --locked --release

FROM node:22.23.4-bookworm-slim AS node-bin
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
    && strip --strip-unneeded /usr/local/bin/node \
    && rm -rf /var/lib/apt/lists/*

FROM node:22.23.4-bookworm-slim AS tools
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/* && npm install -g pnpm@12.29.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/backend/package.json apps/backend/
COPY apps/commands/package.json apps/commands/
COPY apps/extension/package.json apps/extension/
COPY apps/frontend/package.json apps/frontend/
COPY apps/orchestrator/package.json apps/orchestrator/
COPY apps/sdk/package.json apps/sdk/
RUN --mount=type=cache,id=postiz-pnpm,target=/pnpm \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm

FROM tools AS production
RUN --mount=type=cache,id=postiz-pnpm,target=/pnpm \
    rm -rf node_modules apps/sdk/node_modules && \
    pnpm install --prod --ignore-scripts --frozen-lockfile --store-dir /pnpm

FROM tools AS frontend
ARG NEXT_PUBLIC_VERSION=optimized
ENV NEXT_PUBLIC_VERSION=$NEXT_PUBLIC_VERSION NEXT_TELEMETRY_DISABLED=1
COPY apps/frontend/ apps/frontend/
COPY libraries/ libraries/
COPY tsconfig*.json prisma.config.ts ./
RUN pnpm exec prisma generate --schema libraries/nestjs-libraries/src/database/prisma/schema.prisma && \
    NEXT_OUTPUT_STANDALONE=1 NODE_OPTIONS=--max-old-space-size=4096 pnpm run build:frontend && \
    rm -rf apps/frontend/.next/cache apps/frontend/.next/diagnostics apps/frontend/.next/types && \
    rm -f apps/frontend/.next/trace && \
    next_dir=$(find apps/frontend/.next/standalone -path '*/node_modules/next' \( -type d -o -type l \) | head -n 1) && \
    test -n "$next_dir" && cp -aL "$next_dir" /app/next-standalone && \
    rm -rf apps/frontend/.next/standalone && \
    find apps/frontend/.next -name '*.map' -delete

FROM tools AS servers
COPY libraries/ libraries/
COPY apps/backend/ apps/backend/
COPY apps/orchestrator/ apps/orchestrator/
COPY tsconfig*.json prisma.config.ts ./
COPY lean/bundle.cjs lean/lite-schema.cjs lean/
RUN pnpm exec prisma generate --schema libraries/nestjs-libraries/src/database/prisma/schema.prisma && \
    pnpm exec prisma migrate diff --from-empty --to-schema libraries/nestjs-libraries/src/database/prisma/schema.prisma --script --output /app/schema.sql && \
    node lean/lite-schema.cjs /app/schema.sql /app/schema-manifest.json && \
    pnpm run build:backend && pnpm run build:orchestrator && node lean/bundle.cjs && \
    rm -f node_modules/.prisma/client/*.d.ts

FROM servers AS lite-bundle
ARG POSTIZ_LITE_NO_AI=0
COPY lean/lite-bundle.cjs lean/
RUN POSTIZ_LITE_NO_AI=$POSTIZ_LITE_NO_AI node lean/lite-bundle.cjs && \
    rm -f node_modules/.prisma/client/query_compiler_fast_bg.wasm node_modules/.prisma/client/edge.js

FROM production AS lite-dependencies
ARG POSTIZ_LITE_NO_AI=0
COPY lean/lite-pack.cjs lean/
RUN --mount=type=bind,from=lite-bundle,source=/app/lite-backend,target=/app/lite-backend \
    --mount=type=bind,from=frontend,source=/app/apps/frontend/.next,target=/app/apps/frontend/.next \
    --mount=type=bind,from=frontend,source=/app/next-standalone,target=/app/next-standalone \
    POSTIZ_LITE_BACKEND_DIR=/app/lite-backend POSTIZ_LITE_NEXT_STANDALONE=/app/next-standalone POSTIZ_LITE_NO_AI=$POSTIZ_LITE_NO_AI node lean/lite-pack.cjs

FROM node:22.23.4-bookworm-slim AS common
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && adduser --system --group --home /www www
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=frontend /app/apps/frontend/.next apps/frontend/.next/
COPY --from=frontend /app/apps/frontend/public apps/frontend/public/
COPY apps/frontend/package.json apps/frontend/next.config.js apps/frontend/
COPY --from=servers /app/apps/backend/dist apps/backend/dist/
COPY libraries/nestjs-libraries/src/database/prisma/schema.prisma libraries/nestjs-libraries/src/database/prisma/
COPY prisma.config.ts ./

FROM gcr.io/distroless/cc-debian12 AS lite
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PATH=/usr/local/bin:/usr/bin:/bin
COPY --from=node-bin /usr/local/bin/node /usr/local/bin/node
COPY --from=frontend /app/apps/frontend/.next apps/frontend/.next/
COPY --from=frontend /app/apps/frontend/public apps/frontend/public/
COPY apps/frontend/package.json apps/frontend/next.config.js apps/frontend/
COPY --from=lite-bundle /app/lite-backend/apps/backend/src/main.js apps/backend/dist/apps/backend/src/main.js
COPY --from=servers /app/schema.sql /app/schema-manifest.json ./
COPY --from=lite-dependencies /app/lite-runtime/node_modules node_modules/
COPY --from=lite-bundle /app/node_modules/.prisma node_modules/.prisma/
COPY --from=gateway /work/target/release/postiz-gateway /usr/local/bin/postiz-gateway
COPY lean/lite.cjs ./
CMD ["/usr/local/bin/postiz-gateway"]

FROM common AS runtime
COPY --from=production /app/node_modules node_modules/
COPY --from=servers /app/node_modules/.prisma node_modules/.prisma/
COPY --from=servers /app/node_modules/@prisma/engines node_modules/@prisma/engines/
RUN apt-get update && apt-get install -y --no-install-recommends nginx \
    && rm -rf /var/lib/apt/lists/* && chown -R www:www /var/lib/nginx
COPY --from=servers /app/apps/orchestrator/dist apps/orchestrator/dist/
COPY --from=dispatcher /work/target/release/postiz-dispatch /usr/local/bin/
COPY var/docker/nginx.conf /etc/nginx/nginx.conf
COPY lean/start.sh lean/standby.cjs ./
CMD ["bash", "/app/start.sh"]
