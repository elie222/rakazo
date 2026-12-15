FROM node:24.24.0-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624 AS manifests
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
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod \
  --store-dir=/pnpm/store --cpu=current --os=current \
  --filter="@rakazo/api..." --filter="@rakazo/worker..." \
  --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..."

FROM manifests AS media-sandbox
COPY infra/compose/media-sandbox.c /tmp/media-sandbox.c
RUN cc -O2 -Wall -Wextra -Werror -o /tmp/rakazo-media /tmp/media-sandbox.c

FROM manifests AS build
# Only what the image runs (api, worker, web, supervisor) and the root build tools, with
# native binaries for this image's platform alone. Mobile, desktop and the marketing site
# never run here.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile \
  --store-dir=/pnpm/store --cpu=current --os=current \
  --filter=. --filter="@rakazo/api..." --filter="@rakazo/worker..." \
  --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..."
# Normalize modes: a restrictive host umask (e.g. 077 on hardened hosts) would otherwise
# leave the copied tree unreadable to USER node at runtime.
COPY --chmod=755 . .
RUN pnpm --filter @rakazo/db generate
RUN pnpm --filter @rakazo/api --filter @rakazo/worker build
RUN RAKAZO_ALLOW_DEV_SECRETS=1 pnpm --filter @rakazo/web build
# Build and test tooling stays here; the runtime takes its dependencies from the deps stage.
RUN find . -name node_modules -type d -prune -exec rm -rf {} + \
  && rm -rf apps/desktop apps/mobile apps/www docs examples

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
COPY infra/sandboxes/computer/apt-security.sh /tmp/apt-security.sh
RUN /tmp/apt-security.sh
# Prisma's migration engine detects and links against OpenSSL. A stdio MCP server that runs on
# another machine is launched over ssh, which the slim base image does not ship.
# The server rasterizes plot labels with Fontconfig and needs an installed font.
# Node bundles its own CA roots, but agent CLIs the server starts (such as `agy`) verify TLS
# against the system store, which the slim base image leaves empty.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates openssl openssh-client fontconfig fonts-dejavu-core ffmpeg \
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
COPY --from=media-sandbox /tmp/rakazo-media /usr/local/bin/rakazo-media
RUN install -d -m 750 -o node -g node /data /app/apps/web/node_modules/.vite-temp /app/apps/web/asset-archive /run/ingress
# Last root step, so a cached earlier layer cannot be the filesystem that ships.
RUN /tmp/apt-security.sh --check && rm -f /tmp/apt-security.sh
ARG GIT_SHA
ENV NODE_ENV=production
ENV EMAIL_COPY_DIR=/app/email-copy
ENV GIT_SHA=$GIT_SHA
EXPOSE 3100 5173 7091
# The signal on which a replaced API lets its chat turns end before it exits (apps/api/src/http/drain.ts).
# deploy-main.sh sends it only to an API whose image names one.
LABEL org.rakazo.run-drain-signal=SIGUSR2
USER node
# Check production decoder flags with synthetic input only. The build kernel may
# lack Landlock; the runtime always requires the sandbox for real attachments.
RUN clip="$(mktemp -d)" \
  && ffmpeg -v error -f lavfi -i color=s=32x32:r=2:d=2 -itsoffset 0.5 -f lavfi -i sine=d=0.25 \
    -c:v mpeg4 -threads 1 -c:a aac "$clip/input.mp4" \
  && set -- -v error -max_alloc 67108864 -protocol_whitelist file -f mov -enable_drefs 0 -max_pixels 8388608 -threads 1 \
  && ffprobe "$@" -show_entries stream=codec_type,width,height,avg_frame_rate:stream_side_data=rotation:format=duration -of json "$clip/input.mp4" \
  && ffmpeg -nostdin "$@" -filter_threads 1 -ss 1 -i "$clip/input.mp4" -t 1 -threads 1 -map 0:v:0 \
    -vf fps=1:start_time=0:round=up,scale=32:32 -frames:v 1 -c:v mjpeg -f image2pipe pipe:1 > "$clip/frame.jpg" \
  && ffmpeg -nostdin "$@" -filter_threads 1 -ss 0 -i "$clip/input.mp4" -t 1 -threads 1 -map 0:a:0 \
    -af aresample=24000:async=1:first_pts=0 -ac 1 -ar 24000 -f s16le pipe:1 > "$clip/audio.pcm" \
  && test -s "$clip/frame.jpg" && test "$(wc -c < "$clip/audio.pcm")" -gt 30000 && rm -r "$clip"
CMD ["pnpm", "--filter", "@rakazo/api", "start"]
