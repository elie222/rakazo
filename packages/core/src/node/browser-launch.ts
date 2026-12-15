export const optionalBrowserCache = "/var/tmp/rakazo-browser-$UID";

/** The profile is already shell-quoted and the port comes from the assigned screen. */
export function browserExecLines(profile: string, debugPort: number | string) {
  return [
    "browser=$(command -v rakazo-browser || command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser)",
    `optional="${optionalBrowserCache}"`,
    'if [[ -O "$optional" && ! -L "$optional" && -x "$optional/active/chromium" ]]; then',
    // Self-hosters can pin image wrappers that resolve Chromium by name across releases.
    '  export PATH="$optional/active:$PATH"',
    '  [[ "$browser" == */rakazo-browser ]] || browser="$optional/active/chromium"',
    `elif [[ -f ${profile}/.rakazo-return-profile ]] && IFS= read -r previous < ${profile}/.rakazo-return-profile; then`,
    '  set -- "--profile-directory=$previous" "$@"',
    `  rm -f ${profile}/.rakazo-return-profile`,
    "fi",
    // rakazo-browser owns the full Chromium flag set (and derives the debugger port from DISPLAY);
    // passing those flags here too duplicates every flag in Chromium's argv.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: generated shell parameter expansion
    'case "${browser##*/}" in',
    `  rakazo-browser) exec "$browser" --user-data-dir=${profile} "$@" ;;`,
    "esac",
    `exec "$browser" --test-type --no-sandbox --disable-dev-shm-usage --disable-gpu --enable-unsafe-swiftshader --no-first-run --no-default-browser-check --disable-session-crashed-bubble --hide-crash-restore-bubble --password-store=basic --restore-last-session --start-maximized --remote-debugging-address=127.0.0.1 --remote-debugging-port=${debugPort} --user-data-dir=${profile} "$@"`,
  ];
}
