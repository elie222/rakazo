import { t } from "@lingui/core/macro";
import type { DevicePhone, PhoneAliasInput } from "@rakazo/contracts";
import type { PhoneCredential } from "./paired-phone";

export type PhoneAliasTarget = Pick<PhoneAliasInput, "deviceId" | "expectedAlias">;

/** Older servers omit the alias. Only a verified local pairing can be named here. */
export function phoneAliasTarget(
  phone: DevicePhone,
  localId: string | null,
): PhoneAliasTarget | null {
  if (!phone.paired || !localId || phone.deviceId !== localId || phone.alias === undefined)
    return null;
  return { deviceId: phone.deviceId, expectedAlias: phone.alias };
}

/** A draft can outlive the pairing that opened it. Check the current proof before sending. */
export function phoneAliasChange(
  target: PhoneAliasTarget,
  proof: PhoneCredential | null,
  value: string | null,
): PhoneAliasInput {
  if (proof?.deviceId !== target.deviceId) throw new Error(t`This phone changed. Try again.`);
  return { ...target, deviceToken: proof.token, alias: value === null ? null : value.trim() };
}
