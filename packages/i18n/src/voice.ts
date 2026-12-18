import { t } from "@lingui/core/macro";
import type { VoiceStatus } from "@rakazo/contracts";
import { INCLUDED_VOICE } from "@rakazo/contracts";

export function cloudDefaultLabel() {
  return t`Cloud default`;
}

export function includedVoiceOption(status: VoiceStatus | null) {
  return status?.included ? [{ value: INCLUDED_VOICE, label: cloudDefaultLabel() }] : [];
}

export function liveBackupDisclosure() {
  return t`If the main voice service can’t connect, this backup receives your audio and call context. You can decline and still call.`;
}
