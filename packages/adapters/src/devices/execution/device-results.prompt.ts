import type { DeviceActionId, DeviceActionResult } from "@rakazo/contracts";
import { APP_USAGE_TODAY } from "@rakazo/contracts";

export const PHONE_GRANT_REQUIRED =
  "The selected phone has no bot permission for this action. Ask the user to check access on that phone. Do not switch phones.";
export const PHONE_PLATFORM_UNAVAILABLE =
  "This action is unavailable on the selected phone's platform. Tell the user. Do not switch phones.";
export const PHONE_UNAVAILABLE = {
  error: "That phone is not paired, or the user turned this off on it. Tell the user.",
};
export const NOT_STARTED = {
  error:
    "The phone did not pick up the request in time. Rakazo must be open on it; ask the user to open it and try again.",
};
export const NO_ANSWER = { error: "The phone started but did not answer in time. Try again." };

/** What the run sees for a device's answer; it is also what the effect keeps. */
export function deviceToolResult<A extends DeviceActionId>(
  action: A,
  result: DeviceActionResult<A>,
): unknown {
  switch (action) {
    case APP_USAGE_TODAY:
      if (result.status === "permission_required")
        return {
          error:
            "Usage access is off on that phone. Ask the user to allow it from Rakazo's settings on the phone.",
        };
      if (result.status === "unavailable")
        return { error: "The phone could not read its app usage just now." };
      return result;
  }
}
