FROM node:24.24.0-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624 AS base

# The OpenCode CLI, for servers whose deployment model runs on it (docs/self-host-models.md).
# The baseline amd64 build also runs on CPUs without AVX2.
FROM base AS opencode
ARG TARGETARCH
ARG OPENCODE_VERSION=2.6.7
RUN set -eux; \
  case "$TARGETARCH" in \
    amd64) package=cli-linux-x64-baseline; \
      sha256=c25f16a0ccd911d9f84ebb672b6dfb6504479d0458e3238c27840624c17af2a8 ;; \
    arm64) package=cli-linux-arm64; \
      sha256=844e642c5e194f58e0fa30d975edf222ba16549f449a51b726377f034640d5c7 ;; \
    *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  curl -fsSL -o /tmp/opencode.tgz "https://registry.npmjs.org/@opencode/${package}/-/${package}-${OPENCODE_VERSION}.tgz"; \
  echo "$sha256  /tmp/opencode.tgz" | sha256sum -c -; \
  tar -xzf /tmp/opencode.tgz --no-same-owner --strip-components=2 -C /usr/local/bin package/bin/opencode

FROM base AS manifests
# pnpm lives in the image so containers start without downloading it.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable
WORKDIR /app
# Manifests land before the source tree so editing a source file does not re-run the
# install. pnpm gets a partial workspace: every package listed in pnpm-workspace.yaml
# needs its manifest below, or --frozen-lockfile fails. The store is a cache mount, so
# a lockfile change reuses whatever was already downloaded.
COPY --chmod=755 package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
# The first run fetches pnpm's native binary into COREPACK_HOME; the runtime, which may have no
# network, copies it from here.
RUN corepack install && pnpm --version >/dev/null && chmod -R a+rX "${COREPACK_HOME}"
COPY --chmod=755 patches patches
COPY --chmod=755 apps/api/package.json apps/api/
COPY --chmod=755 apps/cli/package.json apps/cli/
COPY --chmod=755 apps/desktop/package.json apps/desktop/
COPY --chmod=755 apps/mobile/package.json apps/mobile/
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
# Production dependencies get their own stage, built from the manifests alone, so the runtime's
# largest layer stays byte-identical until the lockfile changes and a deploy downloads only the
# app's own files.
FROM manifests AS deps
RUN --mount=type=cache,id=pnpm-runtime-store,target=/pnpm/runtime-store pnpm install --frozen-lockfile --prod \
  --store-dir=/pnpm/runtime-store --cpu=current --os=current \
  --filter="@rakazo/api..." --filter="@rakazo/worker..." \
  --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..."

# Production peers pull in TypeScript 7. Keep its declarations, but leave the Go-based
# compiler and its embedded standard library out of the runtime on both architectures.
RUN find node_modules -path '*/@typescript/typescript-linux-*/lib/tsc' -type f -delete

FROM manifests AS build
# Only what the image runs (api, worker, web, supervisor) and the root build tools, with
# native binaries for this image's platform alone. Mobile, desktop and the marketing site
# never run here.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile \
  --store-dir=/pnpm/store --cpu=current --os=current \
  --filter=. --filter="@rakazo/api..." --filter="@rakazo/worker..." \
  --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..."
# Generate the Prisma client before copying application source so non-schema edits reuse this layer.
COPY --chmod=755 packages/db/prisma/schema.prisma packages/db/prisma/
COPY --chmod=755 packages/db/prisma.config.* packages/db/
RUN pnpm --filter @rakazo/db generate
# Normalize modes: a restrictive host umask (e.g. 077 on hardened hosts) would otherwise
# leave the copied tree unreadable to USER node at runtime. Copy only what the server and web
# builds use so edits to mobile, desktop, www, docs, or examples do not bust this layer.
COPY --chmod=755 tsconfig.base.json lingui.config.ts ./
COPY --chmod=755 scripts scripts
COPY --chmod=755 packages packages
COPY --chmod=755 infra infra
COPY --chmod=755 apps/api apps/api
COPY --chmod=755 apps/worker apps/worker
COPY --chmod=755 apps/web apps/web
RUN RAKAZO_ALLOW_DEV_SECRETS=1 pnpm --parallel \
  --filter @rakazo/api --filter @rakazo/worker --filter @rakazo/web build
# Build and test tooling stays here; the runtime takes its dependencies from the deps stage.
RUN find . -name node_modules -type d -prune -exec rm -rf {} + \
  && rm -rf packages/testkit

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
COPY infra/sandboxes/computer/apt-security.sh /tmp/apt-security.sh
RUN /tmp/apt-security.sh
# Prisma's migration engine detects and links against OpenSSL. A stdio MCP server that runs on
# another machine is launched over ssh, which the slim base image does not ship.
# The server rasterizes plot labels with Fontconfig and needs an installed font.
# Node bundles its own CA roots, but agent CLIs the server starts (such as `agy`) verify TLS
# against the system store, which the slim base image leaves empty.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates openssl openssh-client fontconfig fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*
# Managed stdio package installs need npm; the Node image bundles an older copy.
RUN npm install --global --ignore-scripts npm@11.21.2 && npm cache clean --force
ENV COREPACK_HOME=/usr/local/share/corepack
COPY --from=manifests /usr/local/share/corepack /usr/local/share/corepack
RUN corepack enable
WORKDIR /app
# --link keeps each layer independent of the ones below, so an unchanged one is reused as is.
COPY --link --from=deps /app /app
COPY --link --from=build /app /app
COPY --from=denoland/deno:bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 /deno /usr/local/bin/deno
COPY --link --from=opencode /usr/local/bin/opencode /usr/local/bin/opencode
RUN HOME=/tmp/opencode-check opencode --version && rm -rf /tmp/opencode-check
RUN install -d -m 750 -o node -g node /data /app/apps/web/node_modules/.vite-temp /app/apps/web/asset-archive /run/ingress
# Last root step, so a cached earlier layer cannot be the filesystem that ships. Also checks
# the final rootfs for credentials before any layer is pushed to a registry.
RUN /tmp/apt-security.sh --check && rm -f /tmp/apt-security.sh && bash infra/compose/check-image.sh /
ARG GIT_SHA
ENV NODE_ENV=production
ENV EMAIL_COPY_DIR=/app/email-copy
# Keeps the OpenCode sign-in on the volume the API and worker share, since either can run a turn.
ENV XDG_DATA_HOME=/data/cli
ENV GIT_SHA=$GIT_SHA
EXPOSE 3100 5173 7091
# The signal on which a replaced API lets its chat turns end before it exits (apps/api/src/http/drain.ts).
# deploy-main.sh sends it only to an API whose image names one.
LABEL org.rakazo.run-drain-signal=SIGUSR2
USER node
RUN bash infra/compose/check-native-addons.sh
CMD ["pnpm", "--filter", "@rakazo/api", "start"]
