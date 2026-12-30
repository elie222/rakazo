import { describe, expect, it } from "vitest";
import type { DeviceCalendarGrant } from "./device-calendar-grants.js";
import {
  addDeviceCalendarGrant,
  hasDeviceCalendarGrant,
  revokeDeviceCalendarGrant,
} from "./device-calendar-grants.js";

const reminderWrite: DeviceCalendarGrant = {
  deviceId: "iphone-1",
  listId: "icloud-groceries",
  scope: "reminder_write",
  label: "Groceries",
};

describe("device calendar confirmation grants", () => {
  it("remembers writes per device and list without silently granting reads or other devices", () => {
    const grants = addDeviceCalendarGrant([], reminderWrite);
    expect(
      hasDeviceCalendarGrant(grants, {
        deviceId: "iphone-1",
        listId: "icloud-groceries",
        scope: "reminder_write",
      }),
    ).toBe(true);
    expect(
      hasDeviceCalendarGrant(grants, {
        deviceId: "iphone-1",
        listId: "icloud-groceries",
        scope: "reminder_read",
      }),
    ).toBe(false);
    expect(
      hasDeviceCalendarGrant(grants, {
        deviceId: "iphone-2",
        listId: "icloud-groceries",
        scope: "reminder_write",
      }),
    ).toBe(false);
    expect(
      hasDeviceCalendarGrant(grants, {
        deviceId: "iphone-1",
        listId: "other-list",
        scope: "reminder_write",
      }),
    ).toBe(false);
  });

  it("adds idempotently and revokes cleanly", () => {
    const once = addDeviceCalendarGrant([], reminderWrite);
    const twice = addDeviceCalendarGrant(once, reminderWrite);
    expect(twice).toHaveLength(1);
    expect(
      revokeDeviceCalendarGrant(twice, {
        deviceId: "iphone-1",
        listId: "icloud-groceries",
        scope: "reminder_write",
      }),
    ).toEqual([]);
  });
});
