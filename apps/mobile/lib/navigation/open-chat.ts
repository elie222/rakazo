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

function isChat({ name }: { name: string }): boolean {
  return name === "thread" || name === "group-thread";
}

function chatRouteId(route: { name: string; params?: object }): string | undefined {
  // A bot's settings carry its id too, and are not its chat.
  if (!isChat(route)) return undefined;
  const { sideThreadId, groupId, botId } = (route.params ?? {}) as Record<
    string,
    string | undefined
  >;
  return sideThreadId ?? groupId ?? botId;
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
  let restored: (string | undefined)[] = [];
  let keys: string[] | undefined;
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
        restored = routes.slice(1).map(chatRouteId);
        navigation.dispatch({
          ...CommonActions.reset({ ...stack, index: routes.length - 1, routes }),
          target: stack.key,
        });
        setLeaveRestoredChat((chatId) => {
          const current = findChatStack(navigation.getRootState());
          if (!current || !restored.includes(chatId)) return;
          const gone = restored.indexOf(chatId) + 1;
          const chats = current.routes.slice(1);
          if (gone > chats.length || chats.length > restored.length) return;
          if (
            chats.some((route, i) => route.key !== keys?.[i] || chatRouteId(route) !== restored[i])
          )
            return;
          if (gone === 1) setLeaveRestoredChat(null);
          navigation.dispatch({
            ...CommonActions.reset({
              ...current,
              index: gone - 1,
              routes: current.routes.slice(0, gone),
            }),
            target: current.key,
          });
        });
        return;
      }
    }
    // A chat opened again has the same id but no longer belongs to the launch reset.
    if (restored.length) {
      keys ??= stack.routes.slice(1).map((route) => route.key);
      const departed = restored.findIndex((id, i) => {
        const route = stack.routes[i + 1];
        return !route || route.key !== keys?.[i] || chatRouteId(route) !== id;
      });
      if (departed !== -1) restored.length = departed;
    }
    const route = stack.routes.findLast(
      (item) =>
        isChat(item) && (item.params as { readOnly?: string } | undefined)?.readOnly !== "1",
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
