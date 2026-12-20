import { z } from "zod";

/** Owner-session revoke: DELETE `${USER_DEVICE_PATH}/:deviceId`. Device-token self revoke: DELETE `${USER_DEVICE_PATH}/self`. */
export const USER_DEVICE_PATH = "/api/devices";
export const USER_DEVICE_PAIR_PATH = `${USER_DEVICE_PATH}/pair`;
export const USER_DEVICE_CONNECT_PATH = `${USER_DEVICE_PATH}/connect`;
export const BROWSER_EGRESS_BROWSER_PATH = `${USER_DEVICE_PATH}/browser-egress`;
export const BROWSER_EGRESS_DESKTOP_PATH = `${BROWSER_EGRESS_BROWSER_PATH}/join`;
export const BROWSER_EGRESS_BOTS_PATH = `${BROWSER_EGRESS_BROWSER_PATH}/bots`;
/** POST with the device token and the sign-in cookie: ties a pairing that predates session tracking to that sign-in. */
export const USER_DEVICE_SESSION_PATH = `${USER_DEVICE_PATH}/self/session`;

export const userDevicePairRequest = z.object({
  name: z.string().min(1).max(128),
  /** An Android phone pairs as a phone; every other platform is a computer. */
  platform: z.enum(["darwin", "win32", "linux", "android"]),
  /** A random request key reused when a pairing response is lost; never a bearer credential. */
  pairingKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type UserDevicePairRequest = z.infer<typeof userDevicePairRequest>;

/** A 409 code: the pairing key already paired a device under another sign-in; pair with a new key. */
export const PAIRING_KEY_TAKEN = "PAIRING_KEY_TAKEN";

export interface UserDevicePairResponse {
  deviceId: string;
  /** The account it was paired for. This computer's consent belongs to that account. */
  userId: string;
  /** The server keeps only its hash. */
  token: string;
}

// ask_user counts UTF-16 units. Zod's max counts code points and supplies the UI input limit.
const PHONE_ALIAS_MAX_LENGTH = 80;
export const phoneAliasSchema = z
  .string()
  .trim()
  .min(1)
  .max(PHONE_ALIAS_MAX_LENGTH)
  .refine((alias) => alias.length <= PHONE_ALIAS_MAX_LENGTH);

export const userPhoneSummarySchema = z.object({
  deviceId: z.string(),
  name: z.string(),
  /** Absent on servers without alias editing, null when the phone has no alias. */
  alias: phoneAliasSchema.nullable().optional(),
});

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
  /** Absent from older servers. */
  phones: z.array(userPhoneSummarySchema).optional().default([]),
});
export type UserDeviceList = z.infer<typeof userDeviceListSchema>;
export type UserDeviceSummary = UserDeviceList["devices"][number];
export type UserPhoneSummary = UserDeviceList["phones"][number];
