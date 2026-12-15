# syntax=docker/dockerfile:1
FROM rust:1.90-slim-bookworm AS dispatcher
WORKDIR /work
COPY lean/dispatcher/ ./
RUN cargo build --locked --release

FROM rust:1.90-slim-bookworm AS gateway
WORKDIR /work
COPY lean/gateway/ ./
RUN cargo build --locked --release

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
    NODE_OPTIONS=--max-old-space-size=4096 pnpm run build:frontend && \
    rm -rf apps/frontend/.next/cache && \
    find apps/frontend/.next -name '*.map' -delete

FROM tools AS servers
COPY libraries/ libraries/
COPY apps/backend/ apps/backend/
COPY apps/orchestrator/ apps/orchestrator/
COPY tsconfig*.json prisma.config.ts ./
COPY lean/bundle.cjs lean/
RUN pnpm exec prisma generate --schema libraries/nestjs-libraries/src/database/prisma/schema.prisma && \
    pnpm run build:backend && pnpm run build:orchestrator && node lean/bundle.cjs && \
    rm -f node_modules/.prisma/client/*.d.ts

FROM production AS lite-dependencies
COPY lean/lite-pack.cjs lean/
RUN --mount=type=bind,from=servers,source=/app/apps/backend/dist,target=/app/apps/backend/dist \
    --mount=type=bind,from=frontend,source=/app/apps/frontend/.next,target=/app/apps/frontend/.next \
    node lean/lite-pack.cjs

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

FROM common AS lite
COPY --from=lite-dependencies /app/lite-runtime/node_modules node_modules/
COPY --from=servers /app/node_modules/.prisma node_modules/.prisma/
COPY --from=servers /app/node_modules/@prisma/engines node_modules/@prisma/engines/
COPY --from=gateway /work/target/release/postiz-gateway /usr/local/bin/
COPY lean/lite.sh lean/lite.cjs ./
CMD ["bash", "/app/lite.sh"]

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
