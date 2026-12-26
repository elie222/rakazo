import { requireOptionalNativeModule } from "expo-modules-core";
import { Alert, Platform } from "react-native";
import type { PlaceReminders, ReminderTarget } from "./place-reminder-flow";
import { managePlaceReminder } from "./place-reminder-flow";

const bridge = requireOptionalNativeModule<Partial<PlaceReminders>>("RakazoNotifications");
const native =
  Platform.OS === "ios" &&
  !Platform.isPad &&
  bridge?.schedulePlaceReminder &&
  bridge.hasPlaceReminder &&
  bridge.cancelPlaceReminder
    ? (bridge as PlaceReminders)
    : null;
export const canSetPlaceReminder = native !== null;

export async function clearPlaceReminder(sameAccount: boolean) {
  if (!sameAccount) await native?.cancelPlaceReminder();
}

export async function showPlaceReminder(target: ReminderTarget) {
  if (native) await managePlaceReminder(native, Alert.alert, target);
}
