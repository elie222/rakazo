import type { NotificationPermissionsStatus } from "expo-notifications";
import { describe, expect, it } from "vitest";
import {
  currentNotificationPreviews,
  notificationPreviewsOf,
  rememberNotificationPreviews,
} from "./notification-previews";

const status = (allowsPreviews?: number, granted = true) =>
  ({
    status: granted ? "granted" : "denied",
    granted,
    ios: allowsPreviews === undefined ? undefined : { allowsPreviews },
  }) as unknown as NotificationPermissionsStatus;

describe("notification previews", () => {
  it("follows the phone's Show Previews setting, hiding text when unsure", () => {
    // IosAllowsPreviews: NEVER, ALWAYS, WHEN_AUTHENTICATED.
    expect(notificationPreviewsOf(status(0))).toBe("never");
    expect(notificationPreviewsOf(status(1))).toBe("always");
    expect(notificationPreviewsOf(status(2))).toBe("unlocked");
    expect(notificationPreviewsOf(status())).toBe("never");
    expect(notificationPreviewsOf(status(7))).toBe("never");
  });

  it("shows no text before the phone answers, then keeps the latest answer", () => {
    expect(currentNotificationPreviews()).toBe("never");
    rememberNotificationPreviews(status(0));
    expect(currentNotificationPreviews()).toBe("never");
    rememberNotificationPreviews(status(1));
    expect(currentNotificationPreviews()).toBe("always");
  });
});
