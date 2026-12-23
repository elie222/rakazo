import { deferred } from "@rakazo/core/test-async";
import type { AlertButton } from "react-native";
import { beforeEach, expect, it, vi } from "vitest";

type Permission = { granted: boolean; ios?: { allowsAlert: boolean } };

const native = {
  hasPlaceReminder: vi.fn(async () => false),
  cancelPlaceReminder: vi.fn(async () => undefined),
  schedulePlaceReminder: vi.fn<PlaceReminders["schedulePlaceReminder"]>(async () => "saved"),
};
const device = vi.hoisted(() => ({
  account: 1,
  space: "space-1",
  choice: 0,
  alert: vi.fn((_title: string, _message?: string, buttons?: AlertButton[]) => {
    buttons?.[device.choice]?.onPress?.();
  }),
  permissions: vi.fn(async () => ({ granted: true })),
  request: vi.fn(async (): Promise<Permission> => ({ granted: true })),
}));

vi.mock("expo-notifications", () => ({
  getPermissionsAsync: device.permissions,
  requestPermissionsAsync: device.request,
}));
vi.mock("../api/api", () => ({ selectedSpaceId: () => device.space }));
vi.mock("../api/session", () => ({
  currentSessionAccountGeneration: () => device.account,
  snapshotSessionToken: async () => ({ ok: true, value: "test-only-token" }),
}));
vi.mock("../artifacts/artifact-cache-session", () => ({
  artifactCacheSession: async () => "namespace",
}));

import type { PlaceReminders, ReminderTarget } from "./place-reminder-flow";
import { managePlaceReminder } from "./place-reminder-flow";
import { canOfferPlaceReminder } from "./place-reminder-offer";

const showPlaceReminder = (target: ReminderTarget) =>
  managePlaceReminder(native, device.alert, target);

const message = { botId: "bot-1", messageId: "msg-1" };

beforeEach(() => {
  vi.clearAllMocks();
  device.account = 1;
  device.space = "space-1";
  device.choice = 0;
});

it.each([false, true])(
  "sets just one local alert with route IDs only, on entry: %s",
  async (enter) => {
    device.choice = enter ? 1 : 0;
    const target = enter ? { ...message, groupId: "group-1" } : message;
    await Promise.all([showPlaceReminder(target), showPlaceReminder(target)]);
    expect(native.schedulePlaceReminder).toHaveBeenCalledExactlyOnceWith(
      enter,
      expect.any(String),
      {
        kind: "placeReminder",
        reminderSession: "namespace",
        spaceId: "space-1",
        messageId: "msg-1",
        ...(enter ? { groupId: "group-1" } : { botId: "bot-1" }),
      },
    );
    expect(device.permissions).not.toHaveBeenCalled();
  },
);

it("does not ask for permissions on cancel or overwrite an existing reminder", async () => {
  device.choice = 2;
  await showPlaceReminder(message);
  native.hasPlaceReminder.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  device.choice = 0;
  await showPlaceReminder(message);
  expect(native.cancelPlaceReminder).not.toHaveBeenCalled();
  device.choice = 1;
  await showPlaceReminder(message);
  expect(native.cancelPlaceReminder).toHaveBeenCalledOnce();
  expect(device.request).not.toHaveBeenCalled();
  expect(native.schedulePlaceReminder).not.toHaveBeenCalled();
});

it.each([{ granted: false }, { granted: true, ios: { allowsAlert: false } }])(
  "stops before location if notifications are off: %o",
  async (answer) => {
    device.request.mockResolvedValueOnce(answer);
    await showPlaceReminder(message);
    // getPermissionsAsync can stall Expo's native queue on iOS, so only the request is used.
    expect(device.permissions).not.toHaveBeenCalled();
    expect(device.request).toHaveBeenCalledOnce();
    expect(native.schedulePlaceReminder).not.toHaveBeenCalled();
  },
);

it("never continues through an account switch", async () => {
  const pending = deferred<boolean>();
  native.hasPlaceReminder.mockReturnValueOnce(pending.promise);
  const setting = showPlaceReminder(message);
  device.account++;
  pending.resolve(false);
  await setting;
  expect(device.alert).not.toHaveBeenCalled();
  expect(native.schedulePlaceReminder).not.toHaveBeenCalled();
});

it.each(["denied", "unavailable"] as const)(
  "does not confirm a failed native request: %s",
  async (result) => {
    native.schedulePlaceReminder.mockResolvedValueOnce(result);
    await showPlaceReminder(message);
    expect(device.alert.mock.calls.at(-1)?.[0]).toMatch(/precise location|Couldn’t set reminder/);
  },
);

it("is offered in a bot or group chat but not in a side chat or read-only view", () => {
  expect(canOfferPlaceReminder({ readOnly: false, botId: "bot-1" })).toBe(true);
  expect(canOfferPlaceReminder({ readOnly: false, groupId: "group-1" })).toBe(true);
  // Notifications open a chat by bot or group, so a side chat's message would not be found.
  expect(canOfferPlaceReminder({ readOnly: false, sideChat: true, botId: "bot-1" })).toBe(false);
  expect(canOfferPlaceReminder({ readOnly: true, botId: "bot-1" })).toBe(false);
  expect(canOfferPlaceReminder({ readOnly: false })).toBe(false);
});
