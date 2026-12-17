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

# Scheduled snapshots stay eligible as main moves. A manual run or rerun of an
# older commit should still publish its exact tag without rolling edge back.
# Stable releases also advance edge when it is missing or behind the release,
# without ever letting an edge check fail or roll back publication.
edge_revision=""
if [[ "${GITHUB_REF:-}" == refs/heads/main && "${GITHUB_EVENT_NAME:-}" == schedule && "${GITHUB_RUN_ATTEMPT:-}" == 1 ]]; then
  edge_revision="${GITHUB_SHA:?}"
elif [[ "${GITHUB_REF:-}" == refs/heads/main ]]; then
  edge_revision="$(git ls-remote --exit-code origin refs/heads/main | cut -f1)"
  [[ "$edge_revision" =~ ^[a-f0-9]{40}$ ]] || { echo "Could not resolve main." >&2; exit 1; }
elif [[ "${GITHUB_REF:-}" == refs/tags/v* && "${GITHUB_REF:-}" != *-* ]]; then
  current_edge="$(docker buildx imagetools inspect "$IMAGE:edge" \
    --format '{{range .Image}}{{or (index .Config.Labels "org.opencontainers.image.revision") "missing"}}{{println}}{{end}}' 2>/dev/null \
    | tr '[:upper:]' '[:lower:]' | sort -u || true)"
  if [[ -z "$current_edge" || "$current_edge" == "${GITHUB_SHA,,}" ]]; then
    edge_revision="${GITHUB_SHA:?}"
  elif [[ "$current_edge" =~ ^[a-f0-9]{40}$ && -n "${GITHUB_REPOSITORY:-}" ]]; then
    auth_args=()
    if [[ -n "${GITHUB_TOKEN:-}" ]]; then
      auth_args=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
    fi
    compare_status="$(curl -fsS --max-time 15 "${auth_args[@]}" \
      "https://api.github.com/repos/${GITHUB_REPOSITORY}/compare/${current_edge}...${GITHUB_SHA}?per_page=1" 2>/dev/null \
      | jq -r '.status // empty' 2>/dev/null || true)"
    if [[ "$compare_status" == ahead ]]; then
      edge_revision="${GITHUB_SHA:?}"
    fi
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
