import { useLingui } from "@lingui/react/macro";
import type { VoiceCatalogEntry } from "@rakazo/contracts";
import { voiceConnectionMethod } from "@rakazo/i18n/voice";
import { ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useId } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";

/** Picks how a provider is connected, with that connection's form below. */
export function VoiceConnectionMethodRow({
  methods,
  selected,
  disabled,
  onSelect,
  children,
}: {
  methods: VoiceCatalogEntry[];
  selected: VoiceCatalogEntry;
  disabled: boolean;
  onSelect: (provider: string) => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const id = useId();
  return (
    <SettingsRow
      label={<span id={`${id}-label`}>{t`Connect with`}</span>}
      description={
        <span id={`${id}-description`}>{voiceConnectionMethod(selected).description}</span>
      }
      control={
        <ToggleGroup
          variant="segmented"
          spacing={1}
          className="max-w-full flex-wrap"
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-description`}
          disabled={disabled}
          value={[selected.id]}
          onValueChange={([next]) => {
            if (next) onSelect(next);
          }}
        >
          {methods.map(voiceConnectionMethod).map(({ value, label }) => (
            <ToggleGroupItem key={value} value={value} className="grow">
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      }
    >
      {children}
    </SettingsRow>
  );
}
