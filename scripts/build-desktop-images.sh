#!/usr/bin/env bash
# Builds the app, updater and computer images from this checkout with local tags
# (rakazo/app:local, rakazo/updater:local, rakazo/computer:local) for the desktop's
# self-contained local build mode.
set -euo pipefail
cd "$(dirname "$0")/.."
platform="${RAKAZO_IMAGE_PLATFORM:-linux/$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')}"
tag="${RAKAZO_IMAGE_TAG:-local}"
sha="$(git rev-parse HEAD 2>/dev/null || echo local)"
docker build --platform "$platform" -f infra/compose/Dockerfile --build-arg "GIT_SHA=$sha" -t "rakazo/app:$tag" .
docker build --platform "$platform" -f infra/updater/Dockerfile -t "rakazo/updater:$tag" .
docker build --platform "$platform" -f infra/sandboxes/computer/Dockerfile -t "rakazo/computer:$tag" infra/sandboxes/computer
docker images --format '{{.Repository}}:{{.Tag}}  {{.Size}}' | grep "^rakazo/"
