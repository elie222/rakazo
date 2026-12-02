import type { UserDeviceList, UserDeviceSummary, UserPhoneSummary } from "@rakazo/contracts";
import { USER_DEVICE_PATH, userDeviceListSchema } from "@rakazo/contracts";

export type UserDeviceRequest = (
  path: string,
  method: "GET" | "DELETE",
) => Promise<{
  ok: boolean;
  status: number;
  readBody: () => Promise<unknown>;
}>;

async function readUserDevicesWith(
  request: UserDeviceRequest,
  failureMessage: string,
): Promise<UserDeviceList> {
  const response = await request(USER_DEVICE_PATH, "GET");
  if (response.status === 404) return { devices: [], phones: [] };
  if (!response.ok) throw new Error(failureMessage);
  try {
    return userDeviceListSchema.parse(await response.readBody());
  } catch {
    throw new Error(failureMessage);
  }
}

export async function listUserDevicesWith(
  request: UserDeviceRequest,
  failureMessage: string,
): Promise<UserDeviceSummary[]> {
  return (await readUserDevicesWith(request, failureMessage)).devices;
}

export async function listUserPhonesWith(
  request: UserDeviceRequest,
  failureMessage: string,
): Promise<UserPhoneSummary[]> {
  return (await readUserDevicesWith(request, failureMessage)).phones;
}

export async function removeUserDeviceWith(
  request: UserDeviceRequest,
  deviceId: string,
  failureMessage: string,
): Promise<void> {
  const response = await request(`${USER_DEVICE_PATH}/${encodeURIComponent(deviceId)}`, "DELETE");
  if (!response.ok && response.status !== 404) throw new Error(failureMessage);
}
