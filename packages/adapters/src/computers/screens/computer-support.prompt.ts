import path from "node:path";
import { teamBotWorkspaceDirectory } from "./computer-support.js";

export function teamWorkspaceInstruction(botId: string): string {
  const home = teamBotWorkspaceDirectory(botId);
  const root = path.posix.relative(home, "");
  return `Your Team Computer home is ${home}; relative paths and shell working directories start there. Put intentionally shared work under ${root}/shared/. Other bots' folders are in ${root}/bots/; treat them as their working areas. File tools also take shared/ and bots/ from the Team root; the shell does not.`;
}
