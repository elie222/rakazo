import { useLingui } from "@lingui/react/macro";
import type { TicketField } from "@rakazo/contracts";
import { localDateKey } from "@rakazo/core";
import { Platform } from "react-native";
import { SettingsDateRow, settingsDateRowAvailable } from "../settings/settings-date-row";
import { SettingsGroup, SettingsInputRow, SettingsSwitch } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

// Numbers can be negative, and neither platform's decimal pad has a minus key. Android's "numeric"
// keyboard is signed and decimal.
export const numberKeyboard = Platform.OS === "ios" ? "numbers-and-punctuation" : "numeric";

/**
 * One field of a ticket in the control that suits it: a menu for a choice, a date picker for a
 * day, a text entry for the rest. `draft` is the value as text, empty for none.
 */
export function TicketFieldEditor({
  field,
  draft,
  onChange,
}: {
  field: TicketField;
  draft: string;
  onChange: (draft: string) => void;
}) {
  const { t } = useLingui();
  if (field.choices.length) {
    return (
      <SettingsGroup label={field.name}>
        <MenuPicker
          label={field.name}
          showLabel={false}
          choices={[
            ...(field.required ? [] : [{ key: "", label: t`None` }]),
            ...field.choices.map((choice) => ({ key: choice, label: choice })),
          ]}
          value={draft}
          onChange={onChange}
        />
      </SettingsGroup>
    );
  }
  if (field.type === "date" && settingsDateRowAvailable()) {
    const today = () => localDateKey(new Date());
    return (
      <SettingsGroup>
        {field.required ? (
          <SettingsDateRow title={field.name} day={draft || today()} onChange={onChange} />
        ) : (
          <>
            <SettingsSwitch
              label={field.name}
              value={Boolean(draft)}
              onChange={(on) => onChange(on ? today() : "")}
            />
            {draft ? <SettingsDateRow title={t`Date`} day={draft} onChange={onChange} /> : null}
          </>
        )}
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup label={field.name}>
      <SettingsInputRow
        accessibilityLabel={field.name}
        autoCapitalize={field.type === "text" ? "sentences" : "none"}
        autoCorrect={field.type === "text"}
        keyboardType={field.type === "number" ? numberKeyboard : "default"}
        placeholder={field.type === "date" ? "YYYY-MM-DD" : undefined}
        value={draft}
        onChangeText={onChange}
      />
    </SettingsGroup>
  );
}
