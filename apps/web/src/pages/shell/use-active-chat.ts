import type { Bot, Group } from "@rakazo/contracts";
import { chatSnoozed, chatUserBubbleColors } from "@rakazo/core";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { desktopBridge } from "../../lib/platform/desktop";
import type { ChatTarget } from "../../lib/query/query";
import { rememberLastChat } from "../../lib/spaces/last-chat";

/** The chat the shell shows: the one the route names, or one to stand in for it. */
export function useActiveChat({
  botId,
  groupId,
  startChat,
  bots,
  groups,
  now,
  openSpaceId,
}: {
  botId: string | undefined;
  groupId: string | undefined;
  /** The chat reopened from cache when the shell started. */
  startChat: ChatTarget | undefined;
  bots: Bot[];
  groups: Group[];
  now: number;
  openSpaceId: string | null;
}) {
  const inGroup = Boolean(groupId);
  // Until the route names the chat reopened from cache, that chat stands in for it.
  const routeChat = botId || groupId ? undefined : startChat;
  const active =
    inGroup || routeChat?.groupId
      ? undefined
      : (bots.find((b) => b.id === (botId ?? routeChat?.botId)) ??
        // With no chat named, open one that's in the list, not a snoozed one.
        bots.find((b) => !chatSnoozed(b, now)) ??
        bots[0]);
  const userBubble = useMemo(
    () => (active ? chatUserBubbleColors(active.color, active.id) : undefined),
    [active?.color, active?.id],
  );
  const activeGroup = groups.find((group) => group.id === groupId);
  const activeBotId = useRef(active?.id);
  const activeGroupId = useRef(groupId);
  // A suspended switch must leave callbacks targeting the still-visible chat.
  useLayoutEffect(() => {
    activeBotId.current = active?.id;
    activeGroupId.current = groupId;
  }, [active?.id, groupId]);
  const openGroupId = activeGroup?.id;
  // A stand-in for a chat the route does not name is not one the user opened.
  const openBotId = active?.id === botId ? botId : undefined;
  useEffect(() => {
    // Point and Ask is a second window; its bot is not the chat the user left open.
    if (!openSpaceId || desktopBridge()?.pointAsk) return;
    if (openGroupId) rememberLastChat(openSpaceId, { groupId: openGroupId });
    else if (openBotId) rememberLastChat(openSpaceId, { botId: openBotId });
  }, [openSpaceId, openGroupId, openBotId]);
  return { inGroup, routeChat, active, activeGroup, activeBotId, activeGroupId, userBubble };
}
