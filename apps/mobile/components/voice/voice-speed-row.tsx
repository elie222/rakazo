import { useLingui } from "@lingui/react/macro";
import type { SpeechRate } from "@rakazo/core";
import { formatSpeechRate, parseSpeechRate, SPEECH_RATES } from "@rakazo/core";
import { useEffect, useSyncExternalStore } from "react";
import {
  loadSpeechRate,
  saveSpeechRate,
  speechRate,
  subscribeSpeechRate,
} from "../../lib/calls/speech-rate-preference";
import { MenuPicker } from "../ui/menu-picker";

const SPEED_CHOICES = SPEECH_RATES.map((rate) => ({
  key: String(rate),
  label: formatSpeechRate(rate),
}));

/** How fast this device plays spoken replies and call speech. */
export function VoiceSpeedRow() {
  const { t } = useLingui();
  const rate: SpeechRate = useSyncExternalStore(subscribeSpeechRate, speechRate);
  useEffect(() => {
    void loadSpeechRate();
  }, []);
  return (
    <MenuPicker
      label={t`Speed`}
      choices={SPEED_CHOICES}
      value={String(rate)}
      onChange={(key) => void saveSpeechRate(parseSpeechRate(key))}
    />
  );
}
