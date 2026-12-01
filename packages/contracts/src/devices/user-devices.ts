import { z } from "zod";

/** Owner-session revoke: DELETE `${USER_DEVICE_PATH}/:deviceId`. Device-token self revoke: DELETE `${USER_DEVICE_PATH}/self`. */
export const USER_DEVICE_PATH = "/api/devices";
export const USER_DEVICE_PAIR_PATH = `${USER_DEVICE_PATH}/pair`;
export const USER_DEVICE_CONNECT_PATH = `${USER_DEVICE_PATH}/connect`;
/** POST with the device token and the sign-in cookie: ties a pairing that predates session tracking to that sign-in. */
export const USER_DEVICE_SESSION_PATH = `${USER_DEVICE_PATH}/self/session`;
export const DESKTOP_OBSERVE_GRANT_PATH = `${USER_DEVICE_PATH}/self/grants/screen-observe`;
export const DESKTOP_OBSERVE_DELIVERY_PATH = `${USER_DEVICE_PATH}/self/invocations/screen-observe`;

/** The native verifier advertises the delivery formats it consumes on this very socket. */
export const DESKTOP_INVOCATIONS_HEADER = "x-rakazo-desktop-invocations";
export const DESKTOP_ACT_GRANT_PATH = `${USER_DEVICE_PATH}/self/grants/screen-act`;
export const DESKTOP_ACT_DELIVERY_PATH = `${USER_DEVICE_PATH}/self/invocations/screen-act`;

export const DESKTOP_SHELL_GRANT_PATH = `${USER_DEVICE_PATH}/self/grants/shell`;
export const DESKTOP_SHELL_DELIVERY_PATH = `${USER_DEVICE_PATH}/self/invocations/shell`;

// Scoped effects must stay distinct from the space-wide approval history read by older workers.
const desktopEffectKinds = new Map([
  ["user_computer_observe", "desktop.observe.v1"],
  ["user_computer_act", "desktop.act.v1"],
  ["user_computer_shell", "desktop.shell.v1"],
]);
const desktopToolNames = new Map(Array.from(desktopEffectKinds, ([tool, kind]) => [kind, tool]));

export function desktopInvocationEffectKind(toolName: string): string {
  return desktopEffectKinds.get(toolName) ?? toolName;
}

export function desktopInvocationToolName(kind: string): string {
  return desktopToolNames.get(kind) ?? kind;
}

export const desktopActionPaths = {
  execute: { grant: DESKTOP_SHELL_GRANT_PATH, delivery: DESKTOP_SHELL_DELIVERY_PATH },
  screenObserve: { grant: DESKTOP_OBSERVE_GRANT_PATH, delivery: DESKTOP_OBSERVE_DELIVERY_PATH },
  screenAct: { grant: DESKTOP_ACT_GRANT_PATH, delivery: DESKTOP_ACT_DELIVERY_PATH },
} as const;

export const userDevicePairRequest = z.object({
  name: z.string().min(1).max(128),
  platform: z.enum(["darwin", "win32", "linux"]),
  /** A random request key reused when a pairing response is lost; never a bearer credential. */
  pairingKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type UserDevicePairRequest = z.infer<typeof userDevicePairRequest>;

export interface UserDevicePairResponse {
  deviceId: string;
  /** The account it was paired for. This computer's consent belongs to that account. */
  userId: string;
  /** The server keeps only its hash. */
  token: string;
}

export const userDeviceListSchema = z.object({
  devices: z.array(
    z.object({
      deviceId: z.string(),
      name: z.string(),
      platform: z.string().optional(),
      connected: z.boolean(),
      bound: z.boolean().optional(),
    }),
  ),
});
export type UserDeviceList = z.infer<typeof userDeviceListSchema>;
export type UserDeviceSummary = UserDeviceList["devices"][number];
