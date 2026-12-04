import type { ThreadMessage } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback } from "react";
import { hasOpenDialog } from "../../../lib/platform/has-open-dialog";
import type { RpcClient } from "../../../lib/query/rpc";

/**
 * Replying to, quoting, marking unread and clearing the chat from a message in the open chat's
 * transcript.
 */
export function useMessageActions({
  activeId,
  groupId,
  replyToMessage,
  addQuote,
  focusComposer,
  quoteBlocked,
  markBotUnread,
  markGroupUnreadFrom,
}: {
  activeId: string | undefined;
  groupId: string | undefined;
  replyToMessage: (message: ThreadMessage) => void;
  /** Adds a passage after any quotes already waiting in the composer. */
  addQuote: (message: ThreadMessage, quote: string) => void;
  focusComposer: () => boolean;
  /** Something covers the chat (the computer, the drawer or a panel on a phone), so a quote waits. */
  quoteBlocked: boolean;
  markBotUnread: (id: string, messageId?: string) => Promise<unknown>;
  markGroupUnreadFrom: (groupId: string, messageId: string) => void;
}) {
  const quoteMessage = useCallback(
    (message: ThreadMessage, quote: string) => {
      if (quoteBlocked || hasOpenDialog(document, true)) return;
      addQuote(message, quote);
      focusComposer();
    },
    [addQuote, focusComposer, quoteBlocked],
  );
  const markMessageUnread = useCallback(
    (message: ThreadMessage) => {
      if (groupId) markGroupUnreadFrom(groupId, message.id);
      else if (activeId) void bestEffort("mark chat unread", markBotUnread(activeId, message.id));
    },
    [activeId, groupId, markBotUnread, markGroupUnreadFrom],
  );
  const clearChatFrom = useCallback(
    (message: ThreadMessage, rpc: RpcClient) =>
      rpc.threads.rewind(
        groupId ? { groupId, messageId: message.id } : { botId: activeId, messageId: message.id },
      ),
    [activeId, groupId],
  );
  return {
    replyToMessage,
    quoteMessage,
    markMessageUnread,
    clearChatFrom: groupId || activeId ? clearChatFrom : undefined,
  };
}
