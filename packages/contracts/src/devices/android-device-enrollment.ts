import * as z from "zod";
import {
  androidUsageGrantPath,
  ANDROID_DEVICE_LIST_PATH as base,
} from "./android-device-settings.js";

export const ANDROID_DEVICE_ENROLL_PATH = `${base}/enroll`;
export const ANDROID_DEVICE_AVAILABILITY_PATH = `${base}/availability`;
export const ANDROID_DEVICE_AUTHORIZATION_HEADER = "x-rakazo-device-authorization";
export const ANDROID_DEVICE_PENDING_ROUTE = `${base}/:deviceId/pending`;
export const androidDevicePendingPath = (id: string) => `${base}/${encodeURIComponent(id)}/pending`;
export const androidDevicePendingResult = z.strictObject({
  pending: z
    .strictObject({
      invocationId: z.string().min(1),
      runId: z.string().min(1),
      spaceId: z.string().min(1),
      deadline: z.iso.datetime(),
    })
    .nullable(),
});
export const ANDROID_DEVICE_CONSENT_ROUTE = `${base}/:deviceId/consent`;
export const androidDeviceConsentPath = (id: string) => `${base}/${encodeURIComponent(id)}/consent`;
export const ANDROID_DEVICE_GRANT_CONFIRMATION_ROUTE = `${base}/:deviceId/app-usage/confirmation`;
export const androidDeviceGrantConfirmationPath = (id: string) =>
  `${androidUsageGrantPath(id)}/confirmation`;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const androidDeviceAvailability = z.strictObject({
  available: z.literal(true),
  storageScope: digest,
});
export const androidDeviceEnrollmentInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  pairingKey: z.uuidv4().toLowerCase(),
});
export const androidDeviceEnrollmentResult = z.strictObject({
  deviceId: z.string().min(1),
  token: digest,
});
export const androidDeviceConsentCommand = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("read") }),
  z.strictObject({ type: z.literal("prepare") }),
  z.strictObject({ type: z.literal("confirm"), challenge: digest }),
  z.strictObject({ type: z.literal("disable") }),
]);
export const androidDeviceConsentResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("confirmed") }),
  z.strictObject({ status: z.literal("disabled") }),
  z.strictObject({ status: z.literal("pending"), challenge: digest }),
]);
export const androidDeviceGrantCommand = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("prepare") }),
  z.strictObject({ type: z.literal("confirm"), challenge: digest }),
]);
export const androidDeviceGrantResponse = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("already-granted") }),
  z.strictObject({ status: z.literal("confirmed") }),
  z.strictObject({ status: z.literal("pending"), challenge: digest }),
]);
