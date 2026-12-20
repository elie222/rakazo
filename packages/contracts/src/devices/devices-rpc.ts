import { oc } from "@orpc/contract";
import * as z from "zod";
import {
  DeviceGrantInput,
  DevicePhoneSchema,
  DeviceResultInput,
  DeviceTokenInput,
  DeviceWorkSchema,
  ReportPhoneCapabilityInput,
} from "./device-actions.js";
import { phoneAliasSchema } from "./user-devices.js";

const phoneAliasInput = z.strictObject({
  deviceId: z.string().min(1).max(64),
  expectedAlias: phoneAliasSchema.nullable(),
  alias: phoneAliasSchema.nullable(),
  /** A save from This phone must still refer to the phone that opened the editor. */
  deviceToken: DeviceTokenInput.shape.deviceToken.optional(),
});
export type PhoneAliasInput = z.infer<typeof phoneAliasInput>;

export const devicesRpc = {
  devices: {
    setPhoneAlias: oc.input(phoneAliasInput).output(z.object({ ok: z.literal(true) })),
    phone: oc.input(DeviceTokenInput).output(DevicePhoneSchema),
    reportCapability: oc
      .input(ReportPhoneCapabilityInput)
      .output(z.object({ accepted: z.boolean() })),
    grant: oc.input(DeviceGrantInput).output(DevicePhoneSchema),
    /** Claims the work waiting for this device and returns its commands. */
    claim: oc.input(DeviceTokenInput).output(z.object({ work: z.array(DeviceWorkSchema) })),
    // Validate the optional observation separately so it cannot invalidate an answer.
    result: oc
      .input(DeviceResultInput.extend({ appUsageAccess: z.unknown().optional() }))
      .output(z.object({ accepted: z.boolean() })),
  },
};
