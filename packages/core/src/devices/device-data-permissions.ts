export const DEVICE_DATA_DOMAINS = ["notes", "calendar", "reminders"] as const;
export type DeviceDataDomain = (typeof DEVICE_DATA_DOMAINS)[number];

export const DEVICE_DATA_ACTIONS = ["read", "write"] as const;
export type DeviceDataAction = (typeof DEVICE_DATA_ACTIONS)[number];

export type DeviceDataPermissionGrant = {
  domain: DeviceDataDomain;
  actions: readonly DeviceDataAction[];
  revoked?: boolean;
};

/**
 * Default-deny check for granular mobile personal-data permissions
 * (notes, calendar, reminders). A revoked grant never authorizes access.
 */
export function isDeviceDataActionAllowed(
  grants: readonly DeviceDataPermissionGrant[],
  request: { domain: DeviceDataDomain; action: DeviceDataAction },
): boolean {
  return grants.some(
    (grant) =>
      !grant.revoked && grant.domain === request.domain && grant.actions.includes(request.action),
  );
}

/**
 * Return a copy of `grants` with all entries for `domain` marked revoked.
 */
export function revokeDeviceDataDomain(
  grants: readonly DeviceDataPermissionGrant[],
  domain: DeviceDataDomain,
): DeviceDataPermissionGrant[] {
  return grants.map((grant) => (grant.domain === domain ? { ...grant, revoked: true } : grant));
}
