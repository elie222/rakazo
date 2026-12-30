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

export function speechServerOptions(
  choices: VoiceCatalogEntry["speechConnections"],
  selected: string,
) {
  if (!choices?.length && !selected) return [];
  const options = (choices ?? []).map(({ id, label }) => ({
    value: id,
    label,
  }));
  if (selected && !options.some((option) => option.value === selected))
    options.push({ value: selected, label: t`Unavailable connection` });
  return [{ value: "", label: t`Enter a URL` }, ...options];
}

export function liveCallDisclosure(server: string) {
  return t`Live calls send your audio, bot instructions and recent messages to ${server} for replies and transcription.`;
}

export function liveBackupDisclosure() {
  return t`If the main voice service can’t connect, this backup receives your audio and call context. You can decline and still call.`;
}
