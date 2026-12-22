import { useLingui } from "@lingui/react/macro";
import type { VoiceCatalogEntry } from "@rakazo/contracts";
import { voiceConnectionMethod } from "@rakazo/i18n/voice";
import { Text } from "react-native";
import { useThemedStyles } from "../../lib/native/native";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { NativeSegmentedControl } from "../native/native-segmented-control";

/** Picks how a provider is connected; nothing to pick when there is one way. */
export function VoiceConnectionMethodPicker({
  methods,
  selected,
  disabled,
  onSelect,
}: {
  methods: VoiceCatalogEntry[];
  selected: VoiceCatalogEntry;
  disabled: boolean;
  onSelect: (provider: string) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createVoiceStyles);
  if (methods.length < 2) return null;
  return (
    <>
      <Text style={styles.fieldLabel}>{t`Connect with`}</Text>
      <NativeSegmentedControl
        accessibilityLabel={t`Connect with`}
        disabled={disabled}
        options={methods.map(voiceConnectionMethod)}
        value={selected.id}
        onChange={onSelect}
      />
      <Text style={styles.note}>{voiceConnectionMethod(selected).description}</Text>
    </>
  );
}
