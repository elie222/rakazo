import { useLingui } from "@lingui/react/macro";
import { Alert } from "react-native";
import { errorText } from "../api/user-error";
import { useSave } from "../query/query";

export type ChatExportTarget = { botId: string } | { groupId: string };

/** Writes the chat's Markdown to a cache file under the server's file name and shares it. */
async function shareChatExport(fileName: string, markdown: string): Promise<void> {
  const [{ Directory, File, Paths }, Sharing] = await Promise.all([
    import("expo-file-system"),
    import("expo-sharing"),
  ]);
  const directory = new Directory(Paths.cache, "chat-exports");
  directory.create({ intermediates: true, idempotent: true });
  // The share sheet takes the file's name; a separator from the server must not leave this folder.
  const file = new File(directory, /^[^/\\.][^/\\]*$/.test(fileName) ? fileName : "chat.md");
  file.create({ overwrite: true });
  file.writeSync(markdown);
  await Sharing.shareAsync(file.uri, {
    mimeType: "text/markdown",
    UTI: "net.daringfireball.markdown",
  });
}

/** Exports a bot or group chat as Markdown and opens the share sheet to save or send it. */
export function useChatExport(target: ChatExportTarget) {
  const { t } = useLingui();
  const exporting = useSave({
    save: async (_, send) => {
      const { fileName, markdown } = await send("threads/exportMarkdown", target);
      await shareChatExport(fileName, markdown);
    },
    // A too-long chat keeps the server's own message.
    onFailed: (error) => Alert.alert(t`Could not export chat`, errorText(error, t`Try again.`)),
  });
  return {
    label: exporting.pending ? t`Exporting chat…` : t`Export chat`,
    pending: exporting.pending,
    run: () => exporting.run(undefined),
  };
}
