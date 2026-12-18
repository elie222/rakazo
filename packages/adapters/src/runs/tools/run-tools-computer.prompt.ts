/** Added to a shell command that failed for want of a display. */
export function shellNoDisplayNotice(screenTool: string): string {
  return `This bot's computer has a screen that is not open yet. Call ${screenTool} to open it, then run the command again without setting DISPLAY.`;
}

/** Returned when a shell command's working directory is not a directory in the bot's home. */
export function shellCwdMissingError(cwd: string, home: string): string {
  return `cwd ${cwd} is not an existing directory inside your home (${home}), so the command did not run. Leave cwd out to run in your home, set cwd to a directory inside it that exists, or cd to any other directory within the command.`;
}
