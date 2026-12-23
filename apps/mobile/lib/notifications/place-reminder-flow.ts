import { t } from "@lingui/core/macro";
import * as Notifications from "expo-notifications";
import type { Alert } from "react-native";
import { selectedSpaceId } from "../api/api";
import { currentSessionAccountGeneration, snapshotSessionToken } from "../api/session";
import { artifactCacheSession } from "../artifacts/artifact-cache-session";

export type PlaceReminders = {
  hasPlaceReminder(): Promise<boolean>;
  cancelPlaceReminder(): Promise<void>;
  schedulePlaceReminder(
    onEntry: boolean,
    body: string,
    data: Record<string, string>,
  ): Promise<"saved" | "cancelled" | "denied" | "unavailable">;
};

export type ReminderTarget = { botId?: string; groupId?: string; messageId: string };

/** A reminder reopens a chat by bot or group, which would miss a side chat's messages. */
export function canOfferPlaceReminder(chat: {
  readOnly: boolean;
  sideChat?: boolean;
  botId?: string;
  groupId?: string;
}) {
  return !chat.readOnly && !chat.sideChat && Boolean(chat.groupId || chat.botId);
}
let busy = false;

export async function managePlaceReminder(
  native: PlaceReminders,
  alert: typeof Alert.alert,
  { botId, groupId, messageId }: ReminderTarget,
) {
  if (busy || (!botId && !groupId)) return;
  busy = true;
  const account = currentSessionAccountGeneration();
  const spaceId = selectedSpaceId();
  const current = () =>
    account === currentSessionAccountGeneration() && spaceId === selectedSpaceId();
  const failed = () => {
    if (current())
      alert(t`Couldn’t set reminder`, t`Try again when your iPhone can find your location.`);
  };
  try {
    const pending = await native.hasPlaceReminder();
    if (!current()) return;
    if (pending) {
      const remove = await new Promise<boolean>((resolve) => {
        alert(t`A place reminder is already set`, t`Keep it or remove it before setting another.`, [
          { text: t`Keep reminder`, style: "cancel", onPress: () => resolve(false) },
          { text: t`Remove reminder`, style: "destructive", onPress: () => resolve(true) },
        ]);
      });
      if (remove && current())
        await native.cancelPlaceReminder().catch(() => {
          if (current()) alert(t`Couldn’t remove reminder`);
        });
      return;
    }
    const choice = await new Promise<"leave" | "return" | null>((resolve) => {
      alert(
        t`Remind me about this message`,
        t`Get one alert when you leave or return to this area (about 200 m). Your location stays on this iPhone.`,
        [
          { text: t`When I leave`, onPress: () => resolve("leave") },
          { text: t`When I return`, onPress: () => resolve("return") },
          { text: t`Cancel`, style: "cancel", onPress: () => resolve(null) },
        ],
      );
    });
    if (!choice || !current()) return;
    // getPermissionsAsync can hold Expo's shared native queue for minutes on iOS (see push.ts);
    // the request returns the saved answer and only prompts while the user hasn't chosen yet.
    const permission = await Notifications.requestPermissionsAsync();
    if (!current()) return;
    if (!permission.granted || permission.ios?.allowsAlert === false) {
      alert(t`Turn on notifications for Rakazo in Settings to get reminders.`);
      return;
    }
    const session = await snapshotSessionToken();
    if (!session.ok || !session.value || !current()) return failed();
    // The device namespace survives token rotation, but not a sign-out or server change.
    const reminderSession = await artifactCacheSession(session.value);
    if (!current()) return;
    const result = await native.schedulePlaceReminder(
      choice === "return",
      t`Reminder: tap to open your message.`,
      {
        kind: "placeReminder",
        reminderSession,
        messageId,
        ...(spaceId ? { spaceId } : {}),
        ...(groupId ? { groupId } : { botId: botId! }),
      },
    );
    if (!current() || result === "cancelled") return;
    if (result === "denied") {
      alert(t`Allow precise location while using Rakazo in Settings to set a reminder.`);
    } else if (result === "saved") {
      alert(t`Reminder set`, t`To remove it, choose “Place reminder” again.`);
    } else failed();
  } catch {
    failed();
  } finally {
    busy = false;
  }
}
