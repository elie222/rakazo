#!/usr/bin/env bash
# Called only after the app image's credential scan passes, under a per-image publication lock.
set -euo pipefail
shopt -s nullglob
files=("${DIGESTS_DIRECTORY:?}"/*)
if [[ ${#files[@]} -lt 1 || ${#files[@]} -gt 2 ]]; then
  echo "Expected one or two image digests, found ${#files[@]}." >&2
  exit 1
fi
sources=()
for file in "${files[@]}"; do
  digest="${file##*/}"
  [[ "$digest" =~ ^[a-f0-9]{64}$ && -f "$file" ]] || { echo "Invalid image digest." >&2; exit 1; }
  sources+=("${IMAGE:?}@sha256:${digest}")
done

# Verify both platforms before making any tag discoverable.
manifest="$(docker buildx imagetools create --dry-run "${sources[@]}")"
for arch in amd64 arm64; do
  jq -e --arg arch "$arch" \
    'any(.manifests[]; .platform.os == "linux" and .platform.architecture == $arch)' \
    <<< "$manifest" >/dev/null || { echo "Image is missing linux/$arch." >&2; exit 1; }
done

github_compare_status() {
  local base="$1" head="$2"
  [[ -n "${GITHUB_REPOSITORY:-}" ]] || return 1
  local auth_args=()
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    auth_args=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  curl -fsS --max-time 15 "${auth_args[@]}" \
    "https://api.github.com/repos/${GITHUB_REPOSITORY}/compare/${base}...${head}?per_page=1" 2>/dev/null \
    | jq -r '.status // empty' 2>/dev/null || true
}

# Only advance :edge when the target commit is strictly ahead of the current :edge
# revision (or :edge is confirmed absent). Never fail a release or roll :edge back
# on transient registry/API errors.
edge_is_ahead() {
  local err_file out current_edge status
  err_file="$(mktemp)"
  if out="$(docker buildx imagetools inspect "$IMAGE:edge" \
    --format '{{range .Image}}{{or (index .Config.Labels "org.opencontainers.image.revision") "missing"}}{{println}}{{end}}' 2>"$err_file")"; then
    rm -f "$err_file"
    current_edge="$(printf '%s\n' "$out" | tr '[:upper:]' '[:lower:]' | sort -u)"
    if [[ "$current_edge" == "${GITHUB_SHA,,}" ]]; then
      return 0
    fi
    [[ "$current_edge" =~ ^[a-f0-9]{40}$ ]] || return 1
    status="$(github_compare_status "$current_edge" "${GITHUB_SHA:?}")"
    [[ "$status" == ahead ]]
    return
  fi
  local err
  err="$(cat "$err_file")"
  rm -f "$err_file"
  # Only treat a confirmed missing tag as absent; skip :edge on transient errors.
  [[ "${err,,}" == *"not found"* || "${err,,}" == *"manifest unknown"* ]]
}

# Scheduled and manual attempt-1 snapshots can advance :edge even if main moves
# during the build, as long as :edge only moves forward. Retries only move :edge
# at the current main tip. Stable releases also advance :edge when the release
# commit is on main and ahead of :edge.
edge_revision=""
if [[ "${GITHUB_REF:-}" == refs/heads/main && "${GITHUB_RUN_ATTEMPT:-1}" == 1 ]]; then
  if edge_is_ahead; then
    edge_revision="${GITHUB_SHA:?}"
  fi
elif [[ "${GITHUB_REF:-}" == refs/heads/main ]]; then
  main_head="$(git ls-remote --exit-code origin refs/heads/main | cut -f1)"
  [[ "$main_head" =~ ^[a-f0-9]{40}$ ]] || { echo "Could not resolve main." >&2; exit 1; }
  if [[ "$main_head" == "${GITHUB_SHA:?}" ]] && edge_is_ahead; then
    edge_revision="${GITHUB_SHA:?}"
  fi
elif [[ "${GITHUB_REF:-}" == refs/tags/v* && "${GITHUB_REF:-}" != *-* ]]; then
  main_relation="$(github_compare_status main "${GITHUB_SHA:?}")"
  if [[ "$main_relation" == identical || "$main_relation" == behind ]] && edge_is_ahead; then
    edge_revision="${GITHUB_SHA:?}"
  fi
fi
tag_args=()
first_tag=""
while IFS= read -r tag; do
  [[ -n "$tag" ]] || continue
  if [[ "$tag" == "$IMAGE:edge" && "$edge_revision" != "${GITHUB_SHA:?}" ]]; then
    continue
  fi
  tag_args+=(-t "$tag")
  [[ -n "$first_tag" ]] || first_tag="$tag"
done <<< "${TAGS:?}"
[[ -n "$first_tag" ]] || { echo "No image tags to publish." >&2; exit 1; }
docker buildx imagetools create "${tag_args[@]}" "${sources[@]}"
published_digest="$(docker buildx imagetools inspect "$first_tag" --format '{{.Manifest.Digest}}')"
[[ "$published_digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "Published image has no digest." >&2; exit 1; }
echo "digest=$published_digest" >> "${GITHUB_OUTPUT:?}"
