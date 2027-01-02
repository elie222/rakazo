/**
 * Windows PowerShell writes the console's code page, while the output is read as UTF-8. The `try`
 * keeps it quiet where PowerShell cannot switch, such as without a console. The command starts on
 * its own line, so a PowerShell error quotes only what was typed.
 */
const POWERSHELL_UTF8 =
  "try{$OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$OutputEncoding}catch{};\n";

/** Interpreter arguments for commands on a native host, independent of the backend's OS. */
export function nativeShellCommandArgv(
  command: string,
  environment: { platform: string; shell: string },
): string[] {
  if (environment.platform !== "win32") return [environment.shell, "-lc", command];
  // PowerShell takes these two only at the very start.
  const script = /^\s*(?:param|using)\b/i.test(command) ? command : `${POWERSHELL_UTF8}${command}`;
  return [environment.shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
}
