/** Interpreter arguments for commands on a native host, independent of the backend's OS. */
export function nativeShellCommandArgv(
  command: string,
  environment: { platform: string; shell: string },
): string[] {
  return environment.platform === "win32"
    ? [environment.shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]
    : [environment.shell, "-lc", command];
}

/** A PowerShell single-quoted string literal. PowerShell also closes one on curly single quotes. */
export function psLiteral(value: string) {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
}
