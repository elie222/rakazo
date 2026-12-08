/** Added to a shell command that failed for want of a display. */
export function shellNoDisplayNotice(screenTool: string): string {
  return `This bot's computer has a screen that is not open yet. Call ${screenTool} to open it, then run the command again without setting DISPLAY.`;
}

/** Returned when a shell command's working directory does not exist on the computer. */
export function shellCwdMissingError(cwd: string, home: string): string {
  return `The directory ${JSON.stringify(cwd)} does not exist, so the command did not run. Your home is ${home}: leave cwd out to run there, set cwd to a directory inside it that exists, or cd to any other directory within the command.`;
}
