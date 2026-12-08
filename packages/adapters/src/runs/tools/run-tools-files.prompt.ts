/** attach_file could not read a path inside the bot's home. */
export function attachFileNotFoundError(filePath: string, teamFolder?: string): string {
  const home = teamFolder ? `your home (${teamFolder})` : "your home";
  return `${filePath} was not found in your home or could not be read. A relative path starts at ${home}, not at the folder a shell command ran in.`;
}

/** attach_file was given an absolute path that does not start at the bot's home. */
export function attachFileOutsideHomeError(filePath: string): string {
  return `${filePath} was not found. Only files in your home can be attached, and an absolute path like this one is looked up inside your home. If the file is elsewhere on the computer, copy it into your home first, then attach the copy.`;
}

/** Why a connector tool's result could not be saved to a file on the bot's computer. */
export const SAVE_FILE_NO_COMPUTER = "no computer is configured for this bot";
export const SAVE_FILE_WRITE_OFF = "This bot may not write files, so the result was not saved.";
export const SAVE_FILE_SECRET_PATH = "That path contains a secret. Choose another file name.";

export function saveFileOutsideHome(filePath: string): string {
  return `${filePath} is not a path inside your home folder`;
}

export function saveFileNoExtension(filePath: string): string {
  return `${filePath} needs a file extension, such as .json`;
}

export function saveFileMayExist(filePath: string): string {
  return `${filePath} already exists, or could not be checked. Choose another path or allow overwriting.`;
}
