import { isRecord } from "@rakazo/core";

/** Only mark a phone already present in the result. Keep its position and permissions unchanged. */
export function directoryWithMessageOrigin(devices: unknown[], sourceDeviceId: string) {
  const source = devices.find(
    (device) => isRecord(device) && device.kind === "phone" && device.deviceId === sourceDeviceId,
  );
  if (!isRecord(source)) return;
  return JSON.stringify({
    devices: devices.map((device) =>
      device === source ? { ...source, sourceOfCurrentUserMessage: true } : device,
    ),
  });
}
