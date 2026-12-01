import { z } from "zod";
import { USER_DEVICE_PATH } from "./user-devices.js";

export const ANDROID_DEVICE_LIST_PATH = `${USER_DEVICE_PATH}/android`;

export function androidUsageGrantPath(deviceId: string) {
  return `${ANDROID_DEVICE_LIST_PATH}/${encodeURIComponent(deviceId)}/app-usage`;
}

export const androidDeviceListResponseSchema = z.object({
  devices: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })),
});
export const androidUsageGrantStatusResponseSchema = z.object({
  status: z.enum(["confirmed", "not-confirmed"]),
});
export const androidUsageGrantRevokedResponseSchema = z.object({ revoked: z.literal(true) });
