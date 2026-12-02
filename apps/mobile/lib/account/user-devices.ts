import { t } from "@lingui/core/macro";
import type { UserDeviceRequest } from "@rakazo/core";
import { listUserDevicesWith, removeUserDeviceWith, renameUserDeviceWith } from "@rakazo/core";
import { fetchAuthenticatedAccountJson } from "../api/api";

const request: UserDeviceRequest = async (path, method, sent) => {
  const { response, body } = await fetchAuthenticatedAccountJson<unknown>(
    path,
    {
      ...(method === "GET" ? {} : { method }),
      ...(sent === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(sent) }),
    },
    method === "GET" ? {} : null,
  );
  return { ok: response.ok, status: response.status, readBody: async () => body };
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
