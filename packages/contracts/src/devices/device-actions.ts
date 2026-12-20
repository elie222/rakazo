import * as z from "zod";
import { userPhoneSummarySchema } from "./user-devices.js";

export const APP_USAGE_TODAY = "app_usage.today";

/** How long a paired phone has to claim and answer an invocation. */
export const DEVICE_INVOCATION_WINDOW_MS = 90_000;

export const MAX_APP_USAGE_APPS = 20;

const instant = z.iso.datetime({ offset: true });

/** A device answers with `ok`, or says why it could not; the server never infers either. */
const AppUsageTodayResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    /** Midnight in the phone's time zone, and when it read the totals. */
    from: instant,
    to: instant,
    timeZone: z.string().min(1).max(64),
    apps: z
      .array(
        z.strictObject({
          name: z.string().max(200),
          packageName: z.string().min(1).max(255),
          /** A day that falls back from daylight saving time lasts 25 hours. */
          foregroundMs: z
            .number()
            .int()
            .min(0)
            .max(25 * 3_600_000),
        }),
      )
      .max(MAX_APP_USAGE_APPS),
  }),
  z.strictObject({ status: z.literal("permission_required") }),
  z.strictObject({ status: z.literal("unavailable") }),
]);

/**
 * What paired devices can be asked to do. Each action has one version, its input and its result;
 * adding an action adds an entry here and a native implementation, nothing else in the router.
 */
export const DeviceActions = {
  [APP_USAGE_TODAY]: {
    version: 1,
    platforms: ["android"],
    input: z.strictObject({ app: z.string().trim().min(1).max(100).optional() }),
    result: AppUsageTodayResult,
  },
} as const;

export const DeviceActionId = z.enum([APP_USAGE_TODAY]);
export type DeviceActionId = z.infer<typeof DeviceActionId>;
export type DeviceActionResult<A extends DeviceActionId> = z.infer<
  (typeof DeviceActions)[A]["result"]
>;
export type AppUsageTodayResult = DeviceActionResult<typeof APP_USAGE_TODAY>;

/** A claimed invocation as the device receives it. The command is sent only after the claim. */
export const DeviceWorkSchema = z.object({
  invocationId: z.string(),
  action: DeviceActionId,
  actionVersion: z.number().int(),
  input: z.unknown(),
  deadline: instant,
});
export type DeviceWork = z.infer<typeof DeviceWorkSchema>;

/** The paired device's credential, kept in the device's secure storage. */
const deviceToken = z.string().min(1).max(256);

const observationTime = z.iso.datetime({ precision: 3 });
/** Only a definite Android usage-access check made during this read. */
export const AppUsageAccess = z.strictObject({
  allowed: z.boolean(),
  observedAt: observationTime,
});

const PhoneCapability = z.strictObject({
  actionId: z.literal(APP_USAGE_TODAY),
  actionVersion: z.literal(DeviceActions[APP_USAGE_TODAY].version),
  support: z.enum(["supported", "unknown"]),
  observedAt: observationTime,
});
export const ReportPhoneCapabilityInput = z.strictObject({
  deviceToken,
  previousObservedAt: observationTime.nullable(),
  capability: PhoneCapability,
});
export type ReportPhoneCapabilityInput = z.infer<typeof ReportPhoneCapabilityInput>;

/** Older servers omit the identity. Only the server can tell which pairing a token proves. */
export const DevicePhoneSchema = userPhoneSummarySchema.partial().extend({
  /** False once the pairing is revoked or its sign-in ended; the phone pairs again. */
  paired: z.boolean(),
  grants: z.array(DeviceActionId),
  /** Absent on older servers. Null means this pairing has never reported. */
  capabilityObservedAt: observationTime.nullable().optional(),
});
export type DevicePhone = z.infer<typeof DevicePhoneSchema>;

export const DeviceTokenInput = z.object({ deviceToken });
export const DeviceGrantInput = z.object({
  deviceToken,
  action: DeviceActionId,
  granted: z.boolean(),
});
export const DeviceResultInput = z.object({
  deviceToken,
  invocationId: z.string().min(1).max(64),
  result: z.unknown(),
});
