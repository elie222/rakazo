import { useNavigationContainerRef } from "expo-router";
import { CommonActions } from "expo-router/react-navigation";
import { useEffect } from "react";
import { selectedSpaceId } from "../api/api";
import type { NotificationRoute } from "../notifications/notification-open";
import { notificationOpenTarget } from "../notifications/notification-open";
import { createDevicePreference } from "../preferences/device-preference";
import { findChatStack } from "./chat-stack";
import { setLeaveRestoredChat } from "./restored-chat";

/** The chat on screen or under another page; null while only the chat list is open. */
const openChat = createDevicePreference<string | null>({
  key: "rakazo.open_chat",
  parse: (raw) => raw,
  serialize: (value) => value,
});

export const loadOpenChat = openChat.load;
export const forgetOpenChat = () => openChat.set(null);

function savedChat(): { chat: NotificationRoute; sideThreadId?: string } | null {
  try {
    const saved = JSON.parse(openChat.get() ?? "null");
    const chat = notificationOpenTarget(saved);
    if (!chat) return null;
    return typeof saved.sideThreadId === "string"
      ? { chat, sideThreadId: saved.sideThreadId }
      : { chat };
  } catch {
    return null;
  }
}

type ChatNavigation = Pick<
  ReturnType<typeof useNavigationContainerRef>,
  "addListener" | "dispatch" | "getRootState"
>;

/**
 * Puts the chat left open back over the list, unless the launch already opened something else,
 * then keeps the saved chat in step with the navigation stack.
 */
export function restoreOpenChat(navigation: ChatNavigation): () => void {
  let started = false;
  const sync = () => {
    const stack = findChatStack(navigation.getRootState());
    if (!stack) return;
    if (!started) {
      started = true;
      const saved = savedChat();
      const chat = saved?.chat;
      const selected = selectedSpaceId();
      const inSpace = !chat?.params.spaceId || !selected || chat.params.spaceId === selected;
      if (chat && inSpace && stack.routes.length === 1 && stack.routes[0]?.name === "index") {
        const route = { name: chat.pathname.slice(1), params: chat.params };
        const routes: { name: string; params?: object }[] = [...stack.routes, route];
        // A side chat goes back over the bot's chat it was opened from.
        if (saved.sideThreadId)
          routes.push({ ...route, params: { ...chat.params, sideThreadId: saved.sideThreadId } });
        navigation.dispatch({
          ...CommonActions.reset({ ...stack, index: routes.length - 1, routes }),
          target: stack.key,
        });
        const restoredId = "groupId" in chat.params ? chat.params.groupId : chat.params.botId;
        setLeaveRestoredChat((chatId) => {
          const current = findChatStack(navigation.getRootState());
          const [list, open, ...above] = current?.routes ?? [];
          const params = open?.params as { botId?: string; groupId?: string } | undefined;
          if (chatId !== restoredId || (params?.groupId ?? params?.botId) !== chatId) return;
          if (!current || !list || above.length > 0) return;
          setLeaveRestoredChat(null);
          navigation.dispatch({
            ...CommonActions.reset({ ...current, index: 0, routes: [list] }),
            target: current.key,
          });
        });
        return;
      }
    }
    const route = stack.routes.findLast(
      ({ name, params }) =>
        (name === "thread" || name === "group-thread") &&
        (params as { readOnly?: string } | undefined)?.readOnly !== "1",
    );
    const params = route?.params as Record<string, unknown> | undefined;
    const next = params
      ? JSON.stringify({
          botId: params.botId,
          groupId: params.groupId,
          name: params.name,
          sideThreadId: params.sideThreadId,
          spaceId: params.spaceId ?? selectedSpaceId() ?? undefined,
        })
      : null;
    if (next !== openChat.get()) void openChat.set(next);
  };
  const stop = navigation.addListener("state", sync);
  sync();
  return () => {
    stop();
    setLeaveRestoredChat(null);
  };
}

export function useOpenChatRestore(ready: boolean): void {
  const navigation = useNavigationContainerRef();
  useEffect(() => (ready ? restoreOpenChat(navigation) : undefined), [ready, navigation]);
}
