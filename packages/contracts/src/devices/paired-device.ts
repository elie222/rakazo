/** A paired device's kind is independent of its operating system. */
export const PAIRED_DEVICE_KIND = { computer: "computer", mobile: "mobile" } as const;

/** Device facts for list_devices. Neither presence nor a capability grants access. */
export interface PairedDeviceDirectory {
  devices: {
    deviceId: string;
    name: string;
    kind: "phone" | "tablet" | "computer";
    platform: string;
    references: { aliases: string[]; roles: string[]; description?: string };
    connection: { status: "online" | "offline" | "unknown"; lastSeenAt: string | null };
    capabilities: {
      actionId: string;
      actionVersion: number | null;
      support: "supported" | "unsupported" | "unknown";
      observedAt: string | null;
    }[];
  }[];
}
