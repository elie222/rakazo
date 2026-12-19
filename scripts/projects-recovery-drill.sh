#!/usr/bin/env bash
set -euo pipefail

if (( $# )); then
  echo "Usage: scripts/projects-recovery-drill.sh" >&2
  exit 2
fi

umask 077
drill_root="$(mktemp -d)"
trap 'rm -rf -- "$drill_root"' EXIT
cd "$drill_root"
drill_root="$(pwd -P)"
for variable in "${!GIT_@}"; do unset "$variable"; done
export HOME="$drill_root/home" XDG_CONFIG_HOME=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 LC_ALL=C
export GIT_AUTHOR_NAME=drill GIT_AUTHOR_EMAIL=drill@example.invalid
export GIT_COMMITTER_NAME=drill GIT_COMMITTER_EMAIL=drill@example.invalid
mkdir -p "$HOME"

readonly clone="$drill_root/srv/code/demo"
readonly state="$drill_root/srv/rakazo-data/dev-workspaces"
readonly backup_dir="$drill_root/backup"
readonly task_one_worktree="$state/space_a/task_one/gen-1"
readonly task_two_old_worktree="$state/space_a/task_two/gen-1"
readonly task_two_worktree="$state/space_a/task_two/gen-2"

build_fixture() {
  git init -q -b main "$clone"
  mkdir -p "$clone/src"
  printf 'demo\n' >"$clone/README.md"
  printf 'one\ntwo\n' >"$clone/src/app.txt"
  printf 'remove me\n' >"$clone/src/remove-me.txt"
  printf '#!/bin/sh\necho build\n' >"$clone/build.sh"
  printf '*.log\n' >"$clone/.gitignore"
  ln -s README.md "$clone/docs-link"
  git -C "$clone" add -A
  git -C "$clone" commit -q -m base
  base_commit="$(git -C "$clone" rev-parse HEAD)"

  local worktree
  for worktree in "$task_one_worktree" "$task_two_old_worktree" "$task_two_worktree"; do
    mkdir -p "${worktree%/*}"
    git -C "$clone" worktree add -q --detach "$worktree" "$base_commit"
  done
  printf 'later\n' >>"$clone/README.md"
  git -C "$clone" commit -q -am later

  printf 'one\nTWO\n' >"$task_one_worktree/src/app.txt"
  rm "$task_one_worktree/src/remove-me.txt"
  chmod +x "$task_one_worktree/src/app.txt"
  mkdir -p "$task_one_worktree/notes"
  printf 'untracked\n' >"$task_one_worktree/notes/new file.txt"
  ln -s ../README.md "$task_one_worktree/notes/readme-link"
  ln -sfn src/app.txt "$task_one_worktree/docs-link"
  printf 'ignored\n' >"$task_one_worktree/debug.log"

  printf 'one\ntwo\nthree\n' >"$task_two_worktree/src/app.txt"
  printf 'old generation edit\n' >"$task_two_old_worktree/README.md"

  printf '%s\n' '{' \
    '  "clear-1": {' \
    '    "operationKey": "clear-1",' \
    '    "action": "clear_interruption",' \
    '    "fromGeneration": 1,' \
    '    "toGeneration": 1,' \
    '    "completedAt": "2026-01-01T00:00:00.000Z"' \
    '  }' \
    '}' >"$state/space_a/task_one/.recovery-ops.json"
  printf '%s\n' '{' \
    '  "reset-1": {' \
    '    "operationKey": "reset-1",' \
    '    "action": "reset_to_base",' \
    '    "fromGeneration": 1,' \
    '    "toGeneration": 2,' \
    '    "completedAt": "2026-01-01T00:00:00.000Z"' \
    '  }' \
    '}' >"$state/space_a/task_two/.recovery-ops.json"
}

verify_worktrees() {
  local worktree
  for worktree in "$task_one_worktree" "$task_two_old_worktree" "$task_two_worktree"; do
    [[ -f "$worktree/.git" ]] || return 1
    [[ "$(git -C "$worktree" rev-parse HEAD)" == "$base_commit" ]] || return 1
    git -C "$clone" worktree list --porcelain | grep -Fx "worktree $worktree" >/dev/null || return 1
  done
}

build_fixture
export GIT_OPTIONAL_LOCKS=0
verify_worktrees
mkdir "$backup_dir"
snapshot="$backup_dir/projects.tgz"
tar -czf "$snapshot" --numeric-owner -C / "${clone#/}" "${state#/}"
git -C "$task_one_worktree" status --short --untracked-files=all > "$backup_dir/status"
test -s "$backup_dir/status"

printf 'after backup\n' >> "$task_one_worktree/notes/new file.txt"
if tar -dzf "$snapshot" -C / >/dev/null 2>&1; then
  echo "Archive comparison missed an untracked edit" >&2
  exit 1
fi
mv "$task_two_worktree" "$drill_root/missing"
if verify_worktrees; then
  echo "Missing generation went undetected" >&2
  exit 1
fi
echo "Detected a changed untracked file and a missing generation."

stage="$(mktemp -d "$drill_root/stage.XXXXXX")"
tar -xzpf "$snapshot" -C "$stage"
tar -dzf "$snapshot" -C "$stage"
for target in "$clone" "$state"; do
  test -d "$stage$target"
  test ! -e "$target.previous"
done
for target in "$clone" "$state"; do
  mv -T "$target" "$target.previous"
  mv -T "$stage$target" "$target"
done

verify_worktrees
tar -dzf "$snapshot" -C /
git -C "$task_one_worktree" status --short --untracked-files=all | diff -u "$backup_dir/status" -
grep -Fx "after backup" "$state.previous/space_a/task_one/gen-1/notes/new file.txt" >/dev/null
echo "Restored three registered worktrees at their pinned commit, including edits, modes, symlinks and receipts."
