FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS dependencies
WORKDIR /app
ENV PNPM_HOME=/opt/pnpm PATH=/opt/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
  npm install -g pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
  pnpm install --frozen-lockfile

FROM dependencies AS builder
COPY . .
RUN pnpm run build && mkdir -p /runtime && mv .next next.config.ts tsconfig.json package.json scripts src /runtime/

FROM dependencies AS web
ENV NODE_ENV=production
COPY --from=builder --chown=node:node /runtime/ ./
RUN mkdir -p /var/lib/growth/exports && chown 1000:1000 /var/lib/growth/exports
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0"]

FROM postgres:18.3-bookworm@sha256:80630f83606d8db77d30b3851b16a9f78be2d0d4dda6f7b82a1fdca5ebe3acba AS worker
WORKDIR /app
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /uvx /usr/local/bin/
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -s /run/secrets/build_ca ]; then \
    sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
    apt-get -o Acquire::https::CaInfo=/run/secrets/build_ca update && \
    apt-get -o Acquire::https::CaInfo=/run/secrets/build_ca install -y --no-install-recommends ca-certificates libgomp1; \
  else \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates libgomp1; \
  fi && rm -rf /var/lib/apt/lists/*
COPY --chown=1000:1000 . .
RUN mkdir -p /var/lib/growth/artifacts /var/lib/growth/backups /var/lib/growth/exports /opt/uv && chown -R 1000:1000 /var/lib/growth /opt/uv
USER 1000:1000
ENV UV_CACHE_DIR=/opt/uv/cache UV_PYTHON_INSTALL_DIR=/opt/uv/python
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -s /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca UV_SYSTEM_CERTS=true; fi; \
  uv sync --no-cache --project analytics --locked --python 3.12
ENV NODE_ENV=production
ENTRYPOINT ["node", "--import", "tsx", "src/server/worker.ts"]
