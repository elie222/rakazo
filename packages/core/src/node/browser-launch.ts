/** The profile is already shell-quoted and the port comes from the assigned screen. */
export function browserExecLines(profile: string, debugPort: number | string) {
  return [
    // rakazo-browser owns the full Chromium flag set (and derives the debugger port from DISPLAY);
    // passing those flags here too duplicates every flag in Chromium's argv.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: generated shell parameter expansion
    'case "${browser##*/}" in',
    `  rakazo-browser) exec "$browser" --user-data-dir=${profile} "$@" ;;`,
    "esac",
    'optional="/var/tmp/rakazo-browser-$UID"',
    'if [[ -O "$optional" && ! -L "$optional" && -x "$optional/active" ]]; then',
    '  browser="$optional/active"',
    `elif [[ -d ${profile}/Camouwolf ]]; then`,
    '  set -- --profile-directory=Default "$@"',
    "fi",
    `exec "$browser" --test-type --no-sandbox --disable-dev-shm-usage --disable-gpu --enable-unsafe-swiftshader --no-first-run --no-default-browser-check --disable-session-crashed-bubble --hide-crash-restore-bubble --password-store=basic --restore-last-session --start-maximized --remote-debugging-address=127.0.0.1 --remote-debugging-port=${debugPort} --user-data-dir=${profile} "$@"`,
  ];
}
