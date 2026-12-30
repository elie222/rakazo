export type DeviceCalendarScope =
  | "calendar_read"
  | "calendar_write"
  | "reminder_read"
  | "reminder_write";

export interface DeviceCalendarGrant {
  deviceId: string;
  listId: string;
  scope: DeviceCalendarScope;
  label?: string;
}

/**
 * Check whether an on-device confirmation can be skipped for a given device,
 * destination list, and exact read/write scope (#6503).
 * Read and write grants are strictly separate; defaults to false (prompt).
 */
export function hasDeviceCalendarGrant(
  grants: readonly DeviceCalendarGrant[],
  target: {
    deviceId: string;
    listId: string;
    scope: DeviceCalendarScope;
  },
): boolean {
  return grants.some(
    (grant) =>
      grant.deviceId === target.deviceId &&
      grant.listId === target.listId &&
      grant.scope === target.scope,
  );
}

/**
 * Add a remembered per-device, per-list confirmation grant idempotently.
 */
export function addDeviceCalendarGrant(
  grants: readonly DeviceCalendarGrant[],
  next: DeviceCalendarGrant,
): DeviceCalendarGrant[] {
  if (hasDeviceCalendarGrant(grants, next)) return [...grants];
  return [...grants, { ...next }];
}

/**
 * Revoke a remembered grant for a specific device, list, and scope.
 */
export function revokeDeviceCalendarGrant(
  grants: readonly DeviceCalendarGrant[],
  target: {
    deviceId: string;
    listId: string;
    scope: DeviceCalendarScope;
  },
): DeviceCalendarGrant[] {
  return grants.filter(
    (grant) =>
      !(
        grant.deviceId === target.deviceId &&
        grant.listId === target.listId &&
        grant.scope === target.scope
      ),
  );
}
