import type { UserDeviceList, UserDeviceSummary, UserPhoneSummary } from "@rakazo/contracts";
import {
  phoneAliasSchema,
  USER_DEVICE_PATH,
  userDeviceListSchema,
  userDevicePairRequest,
} from "@rakazo/contracts";
import { stripDirectionalControls } from "../messages/text-safety.js";

export function pairedDeviceName(value: string) {
  const parsed = userDevicePairRequest.shape.name.safeParse(
    stripDirectionalControls(value)
      .replace(/\p{Cc}/gu, " ")
      .trim(),
  );
  return parsed.success ? parsed.data : "(unnamed)";
}

export function readablePhoneAlias(value: string | null): string | null {
  if (
    !value ||
    stripDirectionalControls(value) !== value ||
    /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) ||
    !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(value)
  )
    return null;
  return phoneAliasSchema.safeParse(value).data ?? null;
}

// Compare what can distinguish a row without rewriting either stored label.
export function visiblePhoneLabel(value: string) {
  return value
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize()
    .replace(/\s+/gu, " ")
    .trim();
}

export function pairedPhoneLabel(phone: UserPhoneSummary) {
  return phone.alias ? `${phone.alias} (${phone.name})` : phone.name;
}

// The menu and confirmation combine both fields. A different phone can have that exact name.
function comparablePhoneLabel(phone: UserPhoneSummary) {
  return pairedPhoneLabel({
    ...phone,
    name: visiblePhoneLabel(phone.name),
    alias: visiblePhoneLabel(phone.alias ?? ""),
  });
}

export function indistinguishablePhone(
  phone: UserPhoneSummary,
  phones: readonly UserPhoneSummary[],
) {
  const label = comparablePhoneLabel(phone);
  return phones.some(
    (other) => other.deviceId !== phone.deviceId && comparablePhoneLabel(other) === label,
  );
}

export type UserDeviceRequest = (
  path: string,
  method: "GET" | "DELETE",
) => Promise<{
  ok: boolean;
  status: number;
  readBody: () => Promise<unknown>;
}>;

/** Computers and phones in one read, so the list never shows one kind before the other. */
export async function listPairedDevicesWith(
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
  return (await listPairedDevicesWith(request, failureMessage)).devices;
}

export async function removeUserDeviceWith(
  request: UserDeviceRequest,
  deviceId: string,
  failureMessage: string,
): Promise<void> {
  const response = await request(`${USER_DEVICE_PATH}/${encodeURIComponent(deviceId)}`, "DELETE");
  if (!response.ok && response.status !== 404) throw new Error(failureMessage);
}
