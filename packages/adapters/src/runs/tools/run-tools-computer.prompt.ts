/** Added to a shell command that failed for want of a display. */
export function shellNoDisplayNotice(screenTool: string): string {
  return `This bot's computer has a screen that is not open yet. Call ${screenTool} to open it, then run the command again without setting DISPLAY.`;
}

/** Returned when a shell command's working directory is not a directory in the bot's home. */
export function shellCwdMissingError(cwd: string, home: string): string {
  return `cwd ${cwd} is not an existing directory inside your home (${home}), so the command did not run. Leave cwd out to run in your home, set cwd to a directory inside it that exists, or cd to any other directory within the command.`;
}

/** Added to a tool result when copied skills may be old or hold files of an earlier version. */
export function skillCopiesOutdatedNotice(names: string[]): string {
  const which = names.length ? `these skills: ${names.join(", ")}` : "the skills in ./.skills";
  return `Could not fully update the copies on this computer of ${which}. They may be out of date or still hold scripts that were rolled back or removed. Run only the files a skill lists when read. For a clean copy, move files worth keeping out of its folder in ./.skills, delete the folder and read the skill again.`;
}
