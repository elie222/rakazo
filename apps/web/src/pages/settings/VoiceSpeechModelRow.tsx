import { useLingui } from "@lingui/react/macro";
import type { VoiceModelInfo } from "@rakazo/contracts";
import { Input, OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";
import { isComposingKey } from "../shell/shell-shortcuts";

export function VoiceSpeechModelRow({
  value,
  choices,
  listsModels,
  defaultModel,
  disabled,
  onChange,
  onSelect,
  onBlur,
}: {
  value: string;
  choices: VoiceModelInfo[];
  listsModels: boolean;
  defaultModel?: string;
  disabled: boolean;
  onChange: (next: string) => void;
  onSelect: (next: string) => void;
  onBlur: () => void;
}) {
  const { t } = useLingui();
  const speechModelId = useId();
  const defaultLabel = defaultModel
    ? (choices.find((model) => model.id === defaultModel)?.label ?? defaultModel)
    : null;

  return (
    <SettingsRow
      label={t`Speech model`}
      labelFor={speechModelId}
      control={
        <div className="w-56">
          {listsModels && choices.length ? (
            <OptionSelect
              id={speechModelId}
              value={value}
              disabled={disabled}
              options={[
                { value: "", label: defaultLabel ? t`Default (${defaultLabel})` : t`Default` },
                ...(value && !choices.some((model) => model.id === value)
                  ? [{ value, label: value }]
                  : []),
                ...choices.map((model) => ({ value: model.id, label: model.label })),
              ]}
              onValueChange={onSelect}
            />
          ) : (
            <Input
              id={speechModelId}
              value={value}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              placeholder={defaultLabel ? t`Default (${defaultLabel})` : t`Optional`}
              onChange={(event) => onChange(event.target.value)}
              onBlur={onBlur}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
          )}
        </div>
      }
    />
  );
}
