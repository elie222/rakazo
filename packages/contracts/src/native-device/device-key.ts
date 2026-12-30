import * as z from "zod";

/** Version the desktop request protocol independently of mobile's existing UUID keys. */
export const MAC_DEVICE_PREFIX = "mac-v1:";
export const NativeCalendarDeviceKey = z.union([
  z.uuidv4(),
  z.templateLiteral([MAC_DEVICE_PREFIX, z.uuidv4()]),
]);
