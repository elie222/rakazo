import { useLingui } from "@lingui/react/macro";
import type { ViewStyle } from "react-native";
import { View } from "react-native";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsSwitch } from "../settings/settings-group";

export function DaybreakConnectionSection({
  value,
  dirty,
  busy,
  saving,
  style,
  onChange,
  onSave,
}: {
  value: boolean;
  dirty: boolean;
  busy: boolean;
  saving: boolean;
  style?: ViewStyle;
  onChange: (value: boolean) => void;
  onSave: () => void;
}) {
  const { t } = useLingui();
  return (
    <View style={style}>
      <SettingsGroup>
        <SettingsSwitch label={t`Daybreak`} value={value} disabled={busy} onChange={onChange} />
      </SettingsGroup>
      {dirty ? (
        <NativeActionButton
          disabled={busy}
          fill
          label={saving ? t`Saving…` : t`Save`}
          onPress={onSave}
          prominence="secondary"
          style={{ marginTop: 12 }}
        />
      ) : null}
    </View>
  );
}
