import { t } from "@lingui/core/macro";
import { Alert } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { useSave } from "../../lib/query/query";

/**
 * Asks, then deletes a message and every later one in this chat. The live stream drops them
 * from the screen.
 */
export function useClearChatFrom(thread: { botId?: string; groupId?: string }) {
  const clear = useSave({
    save: (input: { botId?: string; groupId?: string; messageId: string }, send) =>
      send(
        "threads/rewind",
        input.groupId
          ? { groupId: input.groupId, messageId: input.messageId }
          : { botId: input.botId, messageId: input.messageId },
      ),
    onFailed: (error) => Alert.alert(t`Could not clear the chat`, errorText(error, t`Try again.`)),
  });
  return (message: MobileMessage) =>
    Alert.alert(
      t`Clear the chat from this message?`,
      t`This message and everything after it will be deleted. This can't be undone.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Clear`,
          style: "destructive",
          onPress: () =>
            clear.run({ botId: thread.botId, groupId: thread.groupId, messageId: message.id }),
        },
      ],
    );
}
