FROM node:24.24.0-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624 AS build
# pnpm lives in the image so containers start without downloading it.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable
WORKDIR /app
# Manifests land before the source tree so editing a source file does not re-run the
# install. pnpm gets a partial workspace: every package listed in pnpm-workspace.yaml
# needs its manifest below, or --frozen-lockfile fails. The store is a cache mount, so
# a lockfile change reuses whatever was already downloaded.
COPY --chmod=755 package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
RUN corepack install && chmod -R a+rX "${COREPACK_HOME}"
COPY --chmod=755 patches patches
COPY --chmod=755 apps/api/package.json apps/api/
COPY --chmod=755 apps/desktop/package.json apps/desktop/
COPY --chmod=755 apps/vault/package.json apps/vault/
COPY --chmod=755 apps/web/package.json apps/web/
COPY --chmod=755 apps/worker/package.json apps/worker/
COPY --chmod=755 apps/www/package.json apps/www/
COPY --chmod=755 packages/adapter-kit/package.json packages/adapter-kit/
COPY --chmod=755 packages/adapters/package.json packages/adapters/
COPY --chmod=755 packages/auth/package.json packages/auth/
COPY --chmod=755 packages/chat-ui/package.json packages/chat-ui/
COPY --chmod=755 packages/contracts/package.json packages/contracts/
COPY --chmod=755 packages/core/package.json packages/core/
COPY --chmod=755 packages/db/package.json packages/db/
COPY --chmod=755 packages/i18n/package.json packages/i18n/
COPY --chmod=755 packages/logging/package.json packages/logging/
COPY --chmod=755 packages/memory/package.json packages/memory/
COPY --chmod=755 packages/page-kit/package.json packages/page-kit/
COPY --chmod=755 packages/testkit/package.json packages/testkit/
COPY --chmod=755 packages/ui-tokens/package.json packages/ui-tokens/
COPY --chmod=755 packages/ui-web/package.json packages/ui-web/
COPY --chmod=755 infra/sandboxes/supervisor/package.json infra/sandboxes/supervisor/
COPY --chmod=755 infra/updater/package.json infra/updater/
# Only what the image runs (api, worker, web, supervisor, vault) and the root build tools, with
# native binaries for this image's platform alone. Mobile, desktop and the marketing site
# never run here.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile \
  --store-dir=/pnpm/store --cpu=current --os=current \
  --filter=. --filter="@rakazo/api..." --filter="@rakazo/worker..." \
  --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..." --filter="@rakazo/vault..."
# Normalize modes: a restrictive host umask (e.g. 077 on hardened hosts) would otherwise
# leave the copied tree unreadable to USER node at runtime.
COPY --chmod=755 . .
RUN pnpm --filter @rakazo/db generate
RUN pnpm --filter @rakazo/api --filter @rakazo/worker --filter @rakazo/vault --filter @rakazo/sandbox-supervisor build
RUN RAKAZO_ALLOW_DEV_SECRETS=1 pnpm --filter @rakazo/web build \
  && node -e 'const fs=require("fs"),path=require("path"),zlib=require("zlib"); const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name); if(e.isDirectory())walk(p); else if(/\.(js|css|svg|html|json)$/.test(e.name)&&fs.statSync(p).size>=1024){const raw=fs.readFileSync(p); fs.writeFileSync(p+".br",zlib.brotliCompressSync(raw,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:9}})); fs.writeFileSync(p+".gz",zlib.gzipSync(raw,{level:9}));}}}; walk("apps/web/dist");'
# The runtime keeps production dependencies only; build and test tooling stays in this stage.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  find . -name node_modules -type d -prune -exec rm -rf {} + \
  && pnpm install --frozen-lockfile --prod --prefer-offline \
  --store-dir=/pnpm/store --cpu=current --os=current \
  --filter="@rakazo/api..." --filter="@rakazo/worker..." \
  --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..." --filter="@rakazo/vault..."
RUN rm -rf apps/desktop apps/mobile apps/www docs examples apps/web/e2e packages/testkit \
  && rm -f apps/web/dist/assets/*.map \
  && find apps packages infra -type f \( -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.spec.ts' \) -delete

FROM rust:1.88-bookworm@sha256:af306cfa71d987911a781c37b59d7d67d934f49684058f96cf72079c3626bfe0 AS rust-sidecars
WORKDIR /src/web-proxy-rs
COPY infra/web-proxy-rs/Cargo.toml ./
COPY infra/web-proxy-rs/src ./src
RUN cargo build --release && ls -lh target/release/rakazo-web-proxy
WORKDIR /src/vault-rs
COPY infra/vault-rs/Cargo.toml ./
COPY infra/vault-rs/src ./src
RUN cargo build --release && ls -lh target/release/rakazo-vault

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
COPY infra/sandboxes/computer/apt-security.sh /tmp/apt-security.sh
RUN /tmp/apt-security.sh
# Prisma's migration engine detects and links against OpenSSL.
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
ENV COREPACK_HOME=/usr/local/share/corepack
COPY --from=build /usr/local/share/corepack /usr/local/share/corepack
RUN corepack enable
WORKDIR /app
COPY --from=build /app /app
COPY --from=rust-sidecars /src/web-proxy-rs/target/release/rakazo-web-proxy /usr/local/bin/rakazo-web-proxy
COPY --from=rust-sidecars /src/vault-rs/target/release/rakazo-vault /usr/local/bin/rakazo-vault
RUN install -d -m 750 -o node -g node /data /app/apps/web/node_modules/.vite-temp /app/apps/web/asset-archive
# Last root step, so a cached earlier layer cannot be the filesystem that ships.
RUN /tmp/apt-security.sh --check && rm -f /tmp/apt-security.sh
ARG GIT_SHA
ENV NODE_ENV=production
ENV MALLOC_ARENA_MAX=2
ENV GIT_SHA=$GIT_SHA
EXPOSE 3100 5173 7091 7092
USER node
CMD ["pnpm", "--filter", "@rakazo/api", "start"]
