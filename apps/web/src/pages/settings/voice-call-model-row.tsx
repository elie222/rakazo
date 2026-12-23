import { useLingui } from "@lingui/react/macro";
import type { VoiceModelInfo } from "@rakazo/contracts";
import { OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";

export function VoiceCallModelRow({
  models,
  value,
  disabled,
  onChange,
}: {
  models: VoiceModelInfo[];
  value: string | null | undefined;
  disabled: boolean;
  onChange: (model: string) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  return (
    <SettingsRow
      label={t`Call model`}
      labelFor={id}
      control={
        <div className="w-56">
          <OptionSelect
            id={id}
            value={value ?? models[0]?.id ?? ""}
            disabled={disabled}
            options={models.map((model) => ({ value: model.id, label: model.label }))}
            onValueChange={onChange}
          />
        </div>
      }
    />
  );
}
