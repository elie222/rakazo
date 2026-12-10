import type { NotificationPermissionsStatus } from "expo-notifications";
import type { WidgetPreviews } from "../widgets/widget-snapshot";

/**
 * The phone's Show Previews setting for this app, which decides whether message text may show
 * outside the app (the widgets follow it). Until it is known, and for a value this app does not
 * know, no text shows.
 */
let previews: WidgetPreviews = "never";
let decided = false;
const listeners = new Set<() => void>();

export function notificationPreviewsOf(status: NotificationPermissionsStatus): WidgetPreviews {
  // IosAllowsPreviews: NEVER is 0, ALWAYS 1, WHEN_AUTHENTICATED 2.
  const allows: number | null | undefined = status.ios?.allowsPreviews;
  if (allows === 1) return "always";
  return allows === 2 ? "unlocked" : "never";
}

/** Keeps what a permission answer says about previews. */
export function rememberNotificationPreviews(status: NotificationPermissionsStatus): void {
  decided = status.status !== "undetermined";
  const next = notificationPreviewsOf(status);
  if (next === previews) return;
  previews = next;
  for (const listener of [...listeners]) listener();
}

/** Whether the user has answered the notification permission, so asking again never prompts. */
export const notificationPreviewsDecided = () => decided;

export const currentNotificationPreviews = () => previews;

export function subscribeNotificationPreviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
