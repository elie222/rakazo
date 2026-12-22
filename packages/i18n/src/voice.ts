import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type { VoiceCatalogEntry, VoiceStatus } from "@rakazo/contracts";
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

/** How one way to connect a provider reads beside the others: what it is, covers and costs. */
export function voiceConnectionMethod(entry: VoiceCatalogEntry) {
  const name = entry.nameId
    ? /* lingui-extract-ignore */ i18n._({ id: entry.nameId, message: entry.name })
    : entry.name;
  return {
    value: entry.id,
    label: entry.modelProvider ? name : t`API key`,
    description: entry.liveOnly
      ? t`Calls only. Uses your plan, no API key.`
      : t`Calls, dictation, and replies read aloud. Billed per use.`,
  };
}

export function liveBackupDisclosure() {
  return t`If the main voice service can’t connect, this backup receives your audio and call context. You can decline and still call.`;
}
