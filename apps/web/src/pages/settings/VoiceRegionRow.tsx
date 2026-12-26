import { useLingui } from "@lingui/react/macro";
import { OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";

export function VoiceRegionRow({
  regions,
  provider,
  disabled,
  onChange,
}: {
  regions: { value: string; label: string }[];
  provider: string;
  disabled: boolean;
  onChange: (provider: string) => void;
}) {
  const { t } = useLingui();
  const regionSelectId = useId();
  if (!regions.length) return null;
  return (
    <SettingsRow
      label={t`Region`}
      labelFor={regionSelectId}
      control={
        <OptionSelect
          id={regionSelectId}
          className="w-56 max-w-full"
          value={provider}
          options={regions}
          disabled={disabled}
          onValueChange={onChange}
        />
      }
    />
  );
}
