import { useLingui } from "@lingui/react/macro";
import {
  TICKET_FIELD_CHOICE_MAX_LENGTH,
  TICKET_FIELD_NAME_MAX_LENGTH,
  TICKET_FIELD_TYPES,
} from "@rakazo/contracts";
import { errorCode, localDateKey } from "@rakazo/core";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Platform, ScrollView, StyleSheet } from "react-native";
import { BoardLoadState } from "../../components/board/board-load-state";
import { numberKeyboard } from "../../components/board/ticket-field-editor";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { MenuPicker } from "../../components/ui/menu-picker";
import { TextFieldDialog } from "../../components/ui/name-dialog";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import type { FieldForm, FieldSave } from "../../lib/board/field-form";
import {
  fieldDefaultSuggestion,
  fieldFormOf,
  fieldSave,
  fieldTypeLabel,
  withDefaultValue,
} from "../../lib/board/field-form";
import { parseFieldText } from "../../lib/board/ticket-field-edit";
import { promptText } from "../../lib/dialogs/text-prompt";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

// The code the server gives when tickets lack a value for a field that is becoming required.
const DEFAULT_REQUIRED = "ticket_field.default_required";

type DefaultDialog = { input: FieldSave; text: string; message: string; error: string | null };

/** Adds a board field, or edits one and deletes it. */
export default function BoardFieldScreen() {
  const { fieldId } = useLocalSearchParams<{ fieldId?: string }>();
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const listRead = rpcQuery("tickets/list", {});
  useSpaceChanges("board", () => refreshRpcQueries("tickets/list"), useIsFocused());
  const list = useScreenQuery(listRead);
  const existing = list.data?.fields?.find((field) => field.id === fieldId);
  const [edits, setEdits] = useState<Partial<FieldForm>>({});
  const [defaultDialog, setDefaultDialog] = useState<DefaultDialog | null>(null);
  const form: FieldForm = { ...fieldFormOf(existing), ...edits };
  const change = (next: Partial<FieldForm>) => setEdits((now) => ({ ...now, ...next }));

  const save = useSave({
    save: (input: FieldSave, send) =>
      "create" in input
        ? send("ticketFields/create", input.create)
        : send("ticketFields/update", input.update),
    stale: [listRead.queryKey.slice(0, -1)],
    onSaved: () => router.back(),
    closesScreen: true,
    onFailed: (cause, input) => {
      if (errorCode(cause) === DEFAULT_REQUIRED) askDefault(input);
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

  function askDefault(input: FieldSave) {
    const text = fieldDefaultSuggestion(input.field, localDateKey(new Date()));
    const name = input.field.name;
    const message = t`Tasks without a value for ${name} get this one.`;
    if (Platform.OS !== "ios") {
      setDefaultDialog({ input, text, message, error: null });
      return;
    }
    promptText(Alert, {
      title: t`Default value`,
      message,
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
      disabled: !form.name.trim() || (fieldId !== undefined && !existing) || remove.pending,
      onPress: () => {
        const input = fieldSave(form, existing);
        if (input) save.run(input);
        else router.back();
      },
    },
  });

  if (fieldId && !existing) {
    return (
      <BoardLoadState
        error={list.error}
        onRetry={() => void list.refetch()}
        message={list.data ? t`This field no longer exists.` : undefined}
      />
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
            maxLength={TICKET_FIELD_NAME_MAX_LENGTH}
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
                  maxLength={TICKET_FIELD_CHOICE_MAX_LENGTH}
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
              dimmed={remove.pending || save.pending}
              title={t`Delete field`}
              onPress={() => {
                // Each finished save closes this screen, so one must not follow the other.
                if (save.pending) return;
                Alert.alert(t`Delete field`, t`Its values are removed from every task.`, [
                  { text: t`Cancel`, style: "cancel" },
                  {
                    text: t`Delete`,
                    style: "destructive",
                    onPress: () => remove.run(existing.id),
                  },
                ]);
              }}
            />
          </SettingsGroup>
        ) : null}
      </ScrollView>
      {defaultDialog ? (
        <TextFieldDialog
          title={t`Default value`}
          label={defaultDialog.message}
          submitLabel={t`Save`}
          value={defaultDialog.text}
          error={defaultDialog.error}
          saving={save.pending}
          input={{
            keyboardType: defaultDialog.input.field.type === "number" ? numberKeyboard : "default",
            autoFocus: true,
          }}
          onChange={(text) => setDefaultDialog({ ...defaultDialog, text, error: null })}
          onSubmit={(text) => {
            const error = retryWithDefault(defaultDialog.input, text);
            // Open until the save finishes, so a failed request keeps what was typed.
            setDefaultDialog({ ...defaultDialog, text, error });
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
  });
}
