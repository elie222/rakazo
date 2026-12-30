import { describe, expect, it } from "vitest";
import type { DeviceDataPermissionGrant } from "./device-data-permissions.js";
import { isDeviceDataActionAllowed, revokeDeviceDataDomain } from "./device-data-permissions.js";

describe("device data permission helpers", () => {
  it("is default-deny and checks domain, action, and revocation state", () => {
    const grants: DeviceDataPermissionGrant[] = [
      { domain: "calendar", actions: ["read"] },
      { domain: "reminders", actions: ["read", "write"], revoked: true },
    ];
    expect(isDeviceDataActionAllowed(grants, { domain: "calendar", action: "read" })).toBe(true);
    expect(isDeviceDataActionAllowed(grants, { domain: "calendar", action: "write" })).toBe(false);
    expect(isDeviceDataActionAllowed(grants, { domain: "notes", action: "read" })).toBe(false);
    expect(isDeviceDataActionAllowed(grants, { domain: "reminders", action: "read" })).toBe(false);
  });

  it("revokes only the targeted domain without mutating the original list", () => {
    const grants: DeviceDataPermissionGrant[] = [
      { domain: "calendar", actions: ["read", "write"] },
      { domain: "notes", actions: ["read"] },
    ];
    const updated = revokeDeviceDataDomain(grants, "calendar");
    expect(isDeviceDataActionAllowed(updated, { domain: "calendar", action: "read" })).toBe(false);
    expect(isDeviceDataActionAllowed(updated, { domain: "notes", action: "read" })).toBe(true);
    expect(isDeviceDataActionAllowed(grants, { domain: "calendar", action: "read" })).toBe(true);
  });
});
