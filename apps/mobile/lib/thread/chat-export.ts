import { useLingui } from "@lingui/react/macro";
import { Alert } from "react-native";
import { errorText } from "../api/user-error";
import { useSave } from "../query/query";
import type { SettingsTarget } from "../query/settings-target";
import { chatExportFileName } from "./chat-export-file";

export type ChatExportTarget = { botId: string } | { groupId: string };

/** Writes the chat's Markdown to a cache file under the server's file name and shares it. */
async function shareChatExport(fileName: string, markdown: string): Promise<void> {
  const [{ Directory, File, Paths }, Sharing] = await Promise.all([
    import("expo-file-system"),
    import("expo-sharing"),
  ]);
  // A folder per export: chats can share a file name, and an earlier share may still be reading.
  const directory = new Directory(Paths.cache, "chat-exports", String(Date.now()));
  directory.create({ intermediates: true });
  const file = new File(directory, chatExportFileName(fileName));
  try {
    file.create();
    file.writeSync(markdown);
    await Sharing.shareAsync(file.uri, {
      mimeType: "text/markdown",
      UTI: "net.daringfireball.markdown",
    });
  } finally {
    // The share sheet has closed, so its destination already has its copy.
    directory.delete();
  }
}

/** Exports a bot or group chat as Markdown and opens the share sheet to save or send it. */
export function useChatExport(target: ChatExportTarget, settingsTarget?: SettingsTarget) {
  const { t } = useLingui();
  const exporting = useSave({
    target: settingsTarget,
    save: (_, send) => send("threads/exportMarkdown", target),
    // Runs only while this screen and session are still the ones the export was asked from.
    onSaved: ({ fileName, markdown }) => shareChatExport(fileName, markdown).catch(failed),
    onFailed: (error) => failed(error),
  });
  // A too-long chat keeps the server's own message.
  function failed(error: unknown) {
    Alert.alert(t`Could not export chat`, errorText(error, t`Try again.`));
  }
  return {
    label: exporting.pending ? t`Exporting chat…` : t`Export chat`,
    pending: exporting.pending,
    run: () => exporting.run(undefined),
  };
}
