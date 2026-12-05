import { useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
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
  const exports = new Directory(Paths.cache, "chat-exports");
  // Only the latest export is kept: an earlier share is done, while a receiver may still be reading this one.
  if (exports.exists) exports.delete();
  const directory = new Directory(exports, String(Date.now()));
  directory.create({ intermediates: true });
  const file = new File(directory, chatExportFileName(fileName));
  file.create();
  file.writeSync(markdown);
  await Sharing.shareAsync(file.uri, {
    mimeType: "text/markdown",
    UTI: "net.daringfireball.markdown",
  });
}

/** Exports a bot or group chat as Markdown and opens the share sheet to save or send it. */
export function useChatExport(target: ChatExportTarget, settingsTarget?: SettingsTarget) {
  const { t } = useLingui();
  // Through the share sheet too, which opens after the request has finished.
  const sharing = useRef(false);
  const [shareOpen, setShareOpen] = useState(false);
  // The chat shown now, which a screen that opens another chat in place can change mid-export.
  const shown = useRef(target);
  shown.current = target;
  const exporting = useSave({
    target: settingsTarget,
    save: (asked: ChatExportTarget, send) => send("threads/exportMarkdown", asked),
    // Runs only while this screen and session are still the ones the export was asked from.
    onSaved: ({ fileName, markdown }, asked) => {
      if (JSON.stringify(asked) !== JSON.stringify(shown.current)) return;
      sharing.current = true;
      setShareOpen(true);
      return shareChatExport(fileName, markdown)
        .catch(failed)
        .finally(() => {
          sharing.current = false;
          setShareOpen(false);
        });
    },
    onFailed: (error) => failed(error),
  });
  // A too-long chat keeps the server's own message.
  function failed(error: unknown) {
    Alert.alert(t`Could not export chat`, errorText(error, t`Try again.`));
  }
  const pending = exporting.pending || shareOpen;
  return {
    label: pending ? t`Exporting chat…` : t`Export chat`,
    pending,
    run: () => {
      if (!sharing.current) exporting.run(target);
    },
  };
}
