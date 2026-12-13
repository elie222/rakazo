#!/usr/bin/env bash
# Prints the Chromium sandbox profile to the file an operator points
# PROTECTED_BROWSER_SECCOMP_PROFILE at (see docs/self-host-configuration.md).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

# Vendored from microsoft/playwright v1.64.1, utils/docker/seccomp_profile.json — the release the
# image beside it is pinned to. Keeping it here means provisioning a protected browser needs no
# network and cannot quietly pick up a different policy from a moved tag. Re-copy it when the
# image moves to a newer Playwright.
#
# Chromium chroots its zygote using CAP_SYS_CHROOT inside its own user namespace.
# Docker still drops all container capabilities, and the kernel checks chroot's capability.
jq '(.syscalls[] | select(.names == ["chroot"]) | .includes) = {}' "${here}/seccomp_profile.json"