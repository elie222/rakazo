import { t } from "@lingui/core/macro";
import type { UserDeviceRequest } from "@rakazo/core";
import {
  cancelResponseBody,
  listPairedDevicesWith,
  readBoundedJsonResponse,
  removeUserDeviceWith,
} from "@rakazo/core";

const request: UserDeviceRequest = async (path, method) => {
  const response = await fetch(path, {
    ...(method === "DELETE" ? { method } : {}),
    signal: AbortSignal.timeout(8_000),
  });
  if (method === "DELETE") cancelResponseBody(response);
  return {
    ok: response.ok,
    status: response.status,
    readBody: () => readBoundedJsonResponse<unknown>(response, 64 * 1024),
  };
};

export function listUserDevices() {
  return listPairedDevicesWith(request, t`Could not load`);
}

export function removeUserDevice(deviceId: string) {
  return removeUserDeviceWith(request, deviceId, t`Could not remove`);
}
