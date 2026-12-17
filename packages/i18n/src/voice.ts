import { t } from "@lingui/core/macro";
import type { VoiceCatalogEntry, VoiceCredential, VoiceStatus } from "@rakazo/contracts";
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

export function voiceFieldText(kind: "speech" | "transcription" | "voice") {
  return {
    label:
      kind === "voice" ? t`Voice` : kind === "speech" ? t`Speech model` : t`Transcription model`,
    other: kind === "voice" ? t`Other voice…` : t`Other model…`,
    choose: kind === "voice" ? t`Choose a voice` : t`Choose a model`,
    manual: kind === "voice" ? t`Voice ID` : t`Model ID`,
  };
}

export function voiceProviderLabel(
  entry: VoiceCatalogEntry,
  credentials: VoiceCredential[],
  showConnected = false,
) {
  const saved = credentials.find((credential) => credential.provider === entry.id);
  if (saved?.disconnected) return `${entry.name} (${t`Disconnected`})`;
  return saved && showConnected ? `${entry.name} (${t`Connected`})` : entry.name;
}

export function forgetVoiceServerText() {
  return {
    label: t`Forget server`,
    title: t`Forget this voice server?`,
    description: t`This removes the saved server settings, keys and voice choices from your account and all Spaces.`,
    confirm: t`Forget`,
  };
}
