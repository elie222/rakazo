import { t } from "@lingui/core/macro";
import type { VoiceStatus } from "@rakazo/contracts";
import { INCLUDED_VOICE } from "@rakazo/contracts";
import { modelBillingFailure } from "@rakazo/core";

/** Never send raw provider diagnostics to speech synthesis. */
export function callFailureSpeech(error: string | null | undefined) {
  switch (modelBillingFailure(error)) {
    case "primary":
      return t`The model couldn't answer. Check your model credits or switch models.`;
    case "backup":
      return t`The backup model couldn't answer. Check its credits or switch models.`;
    default:
      return t`Something went wrong. Try again.`;
  }
}

export function cloudDefaultLabel() {
  return t`Cloud default`;
}

export function includedVoiceOption(status: VoiceStatus | null) {
  return status?.included ? [{ value: INCLUDED_VOICE, label: cloudDefaultLabel() }] : [];
}

export function liveBackupDisclosure() {
  return t`If the main voice service can’t connect, this backup receives your audio and call context. You can decline and still call.`;
}
