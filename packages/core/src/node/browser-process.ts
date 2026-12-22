import { shellQuote } from "../primitives/shell-quote.js";

export function browserRunningFunction(profile: string, pidFile: string) {
  const flag = shellQuote(`--user-data-dir=${profile}`);
  const profileQuoted = shellQuote(profile);
  return [
    // Match the configured flag in either NUL-separated argv or Chromium's one-line
    // setproctitle. Searching for the whole flag keeps spaces and " --" inside the path.
    "  cmdline_text() {",
    "    tr '\\0' '\\n' <\"/proc/$1/cmdline\" 2>/dev/null || true",
    "  }",
    "  has_arg() {",
    '    text=$(cmdline_text "$1")',
    '    if printf \'%s\\n\' "$text" | grep -Fx -- "$2" >/dev/null; then return 0; fi',
    '    if printf \' %s \' "$text" | grep -F -- " $2 " >/dev/null; then return 0; fi',
    "    return 1",
    "  }",
    "  has_prefix() {",
    '    text=$(cmdline_text "$1")',
    "    if [ $# -ge 3 ]; then",
    '      case "$text" in',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    '        *"$3"*) text="${text%%"$3"*}${text#*"$3"}" ;;',
    "      esac",
    "    fi",
    '    if printf \'%s\\n\' "$text" | grep -e "^$2" >/dev/null; then return 0; fi',
    '    if printf \' %s \' "$text" | grep -F -- " $2" >/dev/null; then return 0; fi',
    "    return 1",
    "  }",
    "  browser_matches() {",
    "    case \"$1\" in ''|0|*[!0-9]*) return 1 ;; esac",
    '    kill -0 "$1" 2>/dev/null || return 1',
    '    case "$(readlink "/proc/$1/exe" 2>/dev/null)" in */bash|*/dash|*/sh|*/timeout) return 1 ;; esac',
    `    if ! has_arg "$1" ${flag}; then return 1; fi`,
    // Browser.close reads --remote-debugging-port from this PID. Renderers inherit
    // --user-data-dir (and sometimes the port) but always carry --type=.
    // Drop the profile flag first so "--type=" or a port inside that path is not a flag.
    `    if ! has_prefix "$1" '--remote-debugging-port=' ${flag}; then return 1; fi`,
    `    if has_prefix "$1" '--type=' ${flag}; then return 1; fi`,
    `    mkdir -p "$(dirname ${pidFile})" 2>/dev/null || true`,
    `    printf %s "$1" >${pidFile} 2>/dev/null || true`,
    "    return 0",
    "  }",
    "browser_running() {",
    `  tracked=$(cat ${pidFile} 2>/dev/null || true)`,
    `  lock=$(readlink ${profileQuoted}/SingletonLock 2>/dev/null || true)`,
    // Pid files and SingletonLock miss the browser after a supervisor restart or a wrapper
    // whose lock does not point at the process that still has --user-data-dir.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    '  for pid in "$tracked" "${lock##*-}"; do',
    '    if browser_matches "$pid"; then return 0; fi',
    "  done",
    "  if [ -d /proc ]; then",
    // One scan per profile avoids forking several commands per unrelated process.
    // Keep the full scan if grep fails (including an oversized argument list).
    `    candidates=$(LC_ALL=C grep -aFl -- ${flag} /proc/[0-9]*/cmdline 2>/dev/null) || {`,
    `      [ "$?" -eq 1 ] || candidates=$(printf '%s\\n' /proc/[0-9]*/cmdline)`,
    "    }",
    "    for cmdline in $candidates; do",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    '      pid="${cmdline#/proc/}"',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    '      pid="${pid%/cmdline}"',
    '      if browser_matches "$pid"; then return 0; fi',
    "    done",
    "  fi",
    "  return 1",
    "}",
  ];
}
