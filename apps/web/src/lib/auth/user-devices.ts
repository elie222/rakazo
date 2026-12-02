import { t } from "@lingui/core/macro";
import type { UserDeviceRequest } from "@rakazo/core";
import {
  listUserDevicesWith,
  readBoundedJsonResponse,
  removeUserDeviceWith,
  renameUserDeviceWith,
} from "@rakazo/core";

const request: UserDeviceRequest = async (path, method, body) => {
  const response = await fetch(path, {
    ...(method === "GET" ? {} : { method }),
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(8_000),
  });
  if (method !== "GET") await response.body?.cancel();
  return {
    ok: response.ok,
    status: response.status,
    readBody: () => readBoundedJsonResponse<unknown>(response, 64 * 1024),
  };
};

export function listUserDevices() {
  return listUserDevicesWith(request, t`Could not load`);
}

export function removeUserDevice(deviceId: string) {
  return removeUserDeviceWith(request, deviceId, t`Could not remove`);
}

export function renameUserDevice(deviceId: string, name: string) {
  return renameUserDeviceWith(request, deviceId, name, t`Could not rename`);
}
