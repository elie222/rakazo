import { createDevicePreference } from "../preferences/device-preference";

export function createDeviceBooleanPreference(key: string, defaultValue: boolean) {
  return createDevicePreference({
    key,
    parse(raw) {
      const flag = raw?.trim().toLowerCase();
      return flag === "on" || (flag !== "off" && defaultValue);
    },
    serialize: (value: boolean) => (value ? "on" : "off"),
  });
}
