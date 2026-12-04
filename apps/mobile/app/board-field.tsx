import { useLingui } from "@lingui/react/macro";
import { TICKET_FIELD_TYPES } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, View } from "react-native";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../components/settings/settings-group";
import { LoadFailure } from "../components/ui/load-failure";
import { MenuPicker } from "../components/ui/menu-picker";
import { TextFieldDialog } from "../components/ui/name-dialog";
import { errorText } from "../lib/api/user-error";
import type { FieldForm, FieldSave } from "../lib/board/field-form";
import {
  fieldDefaultSuggestion,
  fieldFormOf,
  fieldSave,
  fieldTypeLabel,
  withDefaultValue,
} from "../lib/board/field-form";
import { parseFieldText } from "../lib/board/ticket-field-edit";
import { promptText } from "../lib/dialogs/text-prompt";
import { useSideInsets } from "../lib/layout/side-insets";
import { dayOfLocalDate } from "../lib/native/calendar-day";
import { native, useThemedStyles } from "../lib/native/native";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

// The code the server gives when tickets lack a value for a field that is becoming required.
const DEFAULT_REQUIRED = "ticket_field.default_required";

type DefaultDialog = { input: FieldSave; text: string; error: string | null };

/** Adds a board field, or edits one and deletes it. */
export default function BoardFieldScreen() {
  const { fieldId } = useLocalSearchParams<{ fieldId?: string }>();
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const listRead = rpcQuery("tickets/list", {});
  const list = useScreenQuery(listRead);
  const existing = list.data?.fields.find((field) => field.id === fieldId);
  const [edits, setEdits] = useState<Partial<FieldForm>>({});
  const [defaultDialog, setDefaultDialog] = useState<DefaultDialog | null>(null);
  const form: FieldForm = { ...fieldFormOf(existing), ...edits };
  const change = (next: Partial<FieldForm>) => setEdits((now) => ({ ...now, ...next }));

  const suggestion = ({ field }: FieldSave) =>
    fieldDefaultSuggestion(field, dayOfLocalDate(new Date()));
  const save = useSave({
    save: (input: FieldSave, send) =>
      "create" in input
        ? send("ticketFields/create", input.create)
        : send("ticketFields/update", input.update),
    stale: [listRead.queryKey.slice(0, -1)],
    onSaved: () => router.back(),
    closesScreen: true,
    onFailed: (cause, input) => {
      if (errorCode(cause) === DEFAULT_REQUIRED) askDefault({ input, text: suggestion(input) });
      else Alert.alert(t`Could not save the field`, errorText(cause, t`Try again.`));
    },
  });
  const remove = useSave({
    save: (id: string, send) => send("ticketFields/remove", { id }),
    stale: [listRead.queryKey.slice(0, -1)],
    onSaved: () => router.back(),
    closesScreen: true,
    onFailed: (cause) =>
      Alert.alert(t`Could not delete the field`, errorText(cause, t`Try again.`)),
  });

  /** Sends the save again with the typed default, or returns why it cannot be one. */
  function retryWithDefault(input: FieldSave, text: string): string | null {
    const parsed = parseFieldText(input.field, text);
    if ("error" in parsed) return parsed.error;
    save.run(withDefaultValue(input, parsed.value));
    return null;
  }

  function askDefault({ input, text }: { input: FieldSave; text: string }) {
    if (Platform.OS !== "ios") {
      setDefaultDialog({ input, text, error: null });
      return;
    }
    const name = input.field.name;
    promptText(Alert, {
      title: t`Default value`,
      message: t`Tickets without a value for ${name} get this one.`,
      value: text,
      onSave: (typed) => {
        const error = retryWithDefault(input, typed ?? "");
        if (error) Alert.alert(error);
      },
    });
  }

  useScreenHeader({
    action: {
      label: t`Save`,
      busy: save.pending,
      disabled: !form.name.trim() || (fieldId !== undefined && !existing),
      onPress: () => {
        const input = fieldSave(form, existing);
        if (input) save.run(input);
        else router.back();
      },
    },
  });

  if (fieldId && !existing) {
    return (
      <View style={[styles.centered, sideInsets]}>
        {list.error ? (
          <LoadFailure
            message={errorText(list.error, t`Try again.`)}
            onRetry={() => void list.refetch()}
          />
        ) : (
          <ActivityIndicator color={native.secondaryLabel} />
        )}
      </View>
    );
  }
  return (
    <>
      <ScrollView
        style={[styles.screen, sideInsets]}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <SettingsGroup label={t`Name`}>
          <SettingsInputRow
            accessibilityLabel={t`Name`}
            autoCapitalize="sentences"
            value={form.name}
            onChangeText={(name) => change({ name })}
          />
        </SettingsGroup>
        <SettingsGroup>
          {existing ? (
            <SettingsRow title={t`Type`} value={fieldTypeLabel(existing.type)} />
          ) : (
            <MenuPicker
              label={t`Type`}
              choices={TICKET_FIELD_TYPES.map((type) => ({
                key: type,
                label: fieldTypeLabel(type),
              }))}
              value={form.type}
              onChange={(key) => {
                const type = TICKET_FIELD_TYPES.find((candidate) => candidate === key);
                if (type) change({ type });
              }}
            />
          )}
          <SettingsSwitch
            label={t`Required`}
            value={form.required}
            onChange={(required) => change({ required })}
          />
        </SettingsGroup>
        {form.type === "text" ? (
          <SettingsGroup label={t`Choices`}>
            {form.choices.map((choice, index) => {
              const position = index + 1;
              return (
                <SettingsInputRow
                  // Rows are edited in place, so a row's position is its identity.
                  key={index}
                  accessibilityLabel={t`Choice ${position}`}
                  value={choice}
                  onChangeText={(text) =>
                    change({ choices: form.choices.map((old, at) => (at === index ? text : old)) })
                  }
                />
              );
            })}
            <SettingsRow
              accessibilityRole="button"
              tinted
              title={t`Add choice`}
              onPress={() => change({ choices: [...form.choices, ""] })}
            />
          </SettingsGroup>
        ) : null}
        {existing ? (
          <SettingsGroup>
            <SettingsRow
              accessibilityRole="button"
              destructive
              dimmed={remove.pending}
              title={t`Delete field`}
              onPress={() =>
                Alert.alert(t`Delete field`, t`Its values are removed from every ticket.`, [
                  { text: t`Cancel`, style: "cancel" },
                  {
                    text: t`Delete`,
                    style: "destructive",
                    onPress: () => remove.run(existing.id),
                  },
                ])
              }
            />
          </SettingsGroup>
        ) : null}
      </ScrollView>
      {defaultDialog ? (
        <TextFieldDialog
          title={t`Default value`}
          label={defaultDialog.input.field.name}
          submitLabel={t`Save`}
          value={defaultDialog.text}
          error={defaultDialog.error}
          saving={save.pending}
          input={{
            keyboardType: defaultDialog.input.field.type === "number" ? "decimal-pad" : "default",
            autoFocus: true,
          }}
          onChange={(text) => setDefaultDialog({ ...defaultDialog, text, error: null })}
          onSubmit={(text) => {
            const error = retryWithDefault(defaultDialog.input, text);
            setDefaultDialog(error ? { ...defaultDialog, text, error } : null);
          }}
          onClose={() => setDefaultDialog(null)}
        />
      ) : null}
    </>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 24 },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
  });
}
