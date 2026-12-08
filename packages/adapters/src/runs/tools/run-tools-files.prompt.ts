/** attach_file could not read a path inside the bot's home. */
export function attachFileNotFoundError(filePath: string, home: string): string {
  return `${JSON.stringify(filePath)} was not found in your home (${home}) or could not be read. A relative path starts at your home, not at the folder a shell command ran in.`;
}

/** attach_file was given an absolute path outside the bot's home. */
export function attachFileOutsideHomeError(filePath: string, home: string): string {
  return `${JSON.stringify(filePath)} is outside your home (${home}), and only files in your home can be attached. Copy it into your home with shell, then attach the copy.`;
}
