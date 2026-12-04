import { useLingui } from "@lingui/react/macro";
import { formatSpeechRate, parseSpeechRate, SPEECH_RATES } from "@rakazo/core";
import { OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";
import { speechRate } from "../../lib/calls/speech-rate-preference";

const SPEED_OPTIONS = SPEECH_RATES.map((rate) => ({
  value: String(rate),
  label: formatSpeechRate(rate),
}));

/** How fast this device plays spoken replies and call speech. */
export function VoiceSpeedRow() {
  const { t } = useLingui();
  const id = useId();
  const rate = speechRate.use();
  return (
    <SettingsRow
      label={t`Speed`}
      labelFor={id}
      control={
        <OptionSelect
          id={id}
          className="w-28"
          value={String(rate)}
          options={SPEED_OPTIONS}
          onValueChange={(next) => speechRate.set(parseSpeechRate(next))}
        />
      }
    />
  );
}
