import { z } from "zod";
import { APP_USAGE_TODAY, DeviceActions } from "./device-actions.js";

export const PHONE_APP_USAGE_TOOL = "phone_app_usage";

// Approval and replay keep the original spelling of the effect request.
export const storedPhoneUsage = z.strictObject({
  phone: z.string().min(1).max(128),
  ...DeviceActions[APP_USAGE_TODAY].input.shape,
});
