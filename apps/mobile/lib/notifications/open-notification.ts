import * as Notifications from "expo-notifications";
import { router, useNavigationContainerRef } from "expo-router";
import { CommonActions } from "expo-router/react-navigation";
import { useEffect } from "react";
import { selectedSpaceId } from "../api/api";
import { currentSessionGeneration, snapshotSessionToken } from "../api/session";
import { findChatStack } from "../navigation/chat-stack";
import { closeSettingsSheet } from "../settings/settings-sheet";
import type { NotificationRoute } from "./notification-open";
import {
  notificationResponseRoute,
  notifyNotificationThreadOpened,
  threadRouteId,
} from "./notification-open";

// A retryable response keeps the session generation from its first attempt.
const responseStates = new Map<string, number | "claimed">();

type NotificationNavigation = Pick<
  ReturnType<typeof useNavigationContainerRef>,
  "dispatch" | "getRootState"
>;

// Screens a notification may replace. Settings is closed for a notification either way.
const replaceableScreens = new Set(["index", "thread", "group-thread", "(settings)"]);

/** Opens the chat with the chat list under it, so Back returns to the list. Any other screen
 * in the stack (an editor, the share picker) stays, and the chat opens above it. */
function openNotificationThread(navigation: NotificationNavigation, target: NotificationRoute) {
  const stack = findChatStack(navigation.getRootState());
  if (!stack || stack.routes.some((route) => !replaceableScreens.has(route.name))) {
    closeSettingsSheet();
    router.push(target, {
      dangerouslySingular: threadRouteId,
      ...(!stack ? { withAnchor: true } : {}),
    });
    notifyNotificationThreadOpened(target);
    return;
  }

  const name = target.pathname.slice(1);
  const id = threadRouteId(name, target.params);
  const chat = stack.routes.findLast(
    (route) => route.name === name && threadRouteId(route.name, { ...route.params }) === id,
  );
  const inbox = stack.routes.find((route) => route.name === "index") ?? { name: "index" };
  // Keep the open chat's route key so a new delivery keeps the mounted screen and scroll.
  navigation.dispatch({
    ...CommonActions.reset({
      ...stack,
      index: 1,
      routes: [inbox, { ...chat, name, params: target.params }],
    }),
    target: stack.key,
  });
  notifyNotificationThreadOpened(target);
}

/** Expo's request identifier is the scheduled request. These pushes use the
 * thread id for that value, so a later delivery of the same thread shares it.
 * Legacy pushes without a delivery id can still be distinguished by their Expo delivery date. */
function occurrenceKey(response: Notifications.NotificationResponse): string | null {
  const identifier = response.notification.request.identifier;
  if (!identifier) return null;
  const data = response.notification.request.content.data;
  const deliveryId =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>).deliveryId
      : undefined;
  const occurrence = typeof deliveryId === "string" ? deliveryId.trim() : "";
  if (occurrence) return JSON.stringify([identifier, "deliveryId", occurrence]);
  const { date } = response.notification;
  if (Number.isFinite(date) && date > 0) return JSON.stringify([identifier, "date", date]);
  return JSON.stringify([identifier]);
}

function clearNotificationResponseIfCurrent(key: string): void {
  const last = Notifications.getLastNotificationResponse();
  if (last && key === occurrenceKey(last)) Notifications.clearLastNotificationResponse();
}

export async function openNotificationResponse(
  response: Notifications.NotificationResponse | null | undefined,
  navigation: NotificationNavigation,
): Promise<boolean> {
  if (!response) return false;
  const key = occurrenceKey(response);
  if (!key) return false;
  const previous = responseStates.get(key);
  if (previous === "claimed") return false;
  const target = notificationResponseRoute(response, Notifications.DEFAULT_ACTION_IDENTIFIER);
  const data = response.notification.request.content.data;
  const personalBot =
    response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER &&
    data?.personalSpace &&
    data.personalSpace === selectedSpaceId() &&
    typeof data.personalBot === "string"
      ? data.personalBot
      : null;
  if (!target && !personalBot) return false;
  // Claim before the session read so a cold-start hook and the tap listener
  // cannot both open the same response.
  const currentGeneration = currentSessionGeneration();
  const generation = previous ?? currentGeneration;
  responseStates.set(key, "claimed");
  try {
    const session =
      generation === currentGeneration
        ? await snapshotSessionToken().catch(() => "rejected" as const)
        : null;
    if (session === null || generation !== currentSessionGeneration()) {
      // Consume this delivery so a second callback cannot open it in the replacement session.
      clearNotificationResponseIfCurrent(key);
      return false;
    }
    if (session === "rejected") {
      console.warn("The session read unexpectedly failed for a notification tap");
      responseStates.set(key, generation);
      return false;
    }
    if (!session.ok || !session.value) {
      // Only a confirmed sign-out clears the tap. An unreadable session can retry.
      if (session.ok) {
        clearNotificationResponseIfCurrent(key);
        responseStates.delete(key);
      } else {
        console.warn("Could not read the session for a notification tap");
        responseStates.set(key, generation);
      }
      return false;
    }
    if (personalBot) {
      if (data?.personalSpace !== selectedSpaceId()) return false;
      closeSettingsSheet();
      const suggestions = typeof data.personalItem === "string" ? data.personalItem : "1";
      router.push({ pathname: "/bot-profile", params: { botId: personalBot, suggestions } });
    } else if (target) openNotificationThread(navigation, target);
  } catch {
    if (generation === currentSessionGeneration()) responseStates.set(key, generation);
    return false;
  }
  try {
    clearNotificationResponseIfCurrent(key);
  } catch {
    // Navigation succeeded. A native cleanup failure must not reopen the same tap.
  }
  return true;
}

/** Opens the thread for a notification tap, including the tap that cold-started the app. */
export function useNotificationResponses(enabled: boolean): void {
  const navigation = useNavigationContainerRef();
  const lastResponse = Notifications.useLastNotificationResponse();

  useEffect(() => {
    if (!enabled) return;
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      void openNotificationResponse(response, navigation);
    });
    return () => subscription.remove();
  }, [enabled, navigation]);

  useEffect(() => {
    if (!enabled || !lastResponse) return;
    void openNotificationResponse(lastResponse, navigation);
  }, [enabled, lastResponse, navigation]);
}
