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

/** Calls a paired phone makes with its own credential, under the sign-in that paired it. */
export const devicesRpc = {
  devices: {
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
