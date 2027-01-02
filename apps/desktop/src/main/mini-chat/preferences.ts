import path from "node:path";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";

const files = {
  enabled: "menu-bar-chat.txt",
  previews: "menu-bar-chat-previews.txt",
};

export type MiniChatPreferences = Record<keyof typeof files, boolean>;

export async function readMiniChatPreferences(directory: string): Promise<MiniChatPreferences> {
  const [chat, previews] = await Promise.all([
    readPrivateFile(path.join(directory, files.enabled), 8),
    readPrivateFile(path.join(directory, files.previews), 8),
  ]);
  // An existing chat preference never grants permission to pop up message text.
  return { enabled: chat === null || chat.trim() === "on", previews: previews?.trim() === "on" };
}

export function writeMiniChatPreference(
  directory: string,
  key: keyof MiniChatPreferences,
  value: boolean,
) {
  return writePrivateFile(path.join(directory, files[key]), value ? "on" : "off");
}
