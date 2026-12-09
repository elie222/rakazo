import { useLingui } from "@lingui/react/macro";
import type { Collection, CollectionField, CollectionRecord } from "@rakazo/contracts";
import { COLLECTION_NAME_MAX_LENGTH, defaultCollectionFields } from "@rakazo/contracts";
import { useEffect, useState } from "react";
import { Alert, Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SheetBar, SheetBarClose, SheetBarConfirm } from "../../components/native/sheet-bar";
import {
  SettingsDateRow,
  settingsDateRowAvailable,
} from "../../components/settings/settings-date-row";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../api/user-error";
import { dayOfLocalDate } from "../native/calendar-day";
import { native, useThemedStyles } from "../native/native";
import { rpcQuery, useSave } from "../query/query";
import {
  buildRecordSubmitValues,
  createRecordDraft,
  isRecordDraftValid,
  toggleMultiSelectOption,
  updateRecordDraft,
} from "./record-draft";

export function CreateListSheet({
  visible,
  onClose,
  onCreated,
}: {
  visible: boolean;
  onClose: () => void;
  onCreated: (collection: Collection) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const [name, setName] = useState("");
  const [withStatus, setWithStatus] = useState(true);

  useEffect(() => {
    if (!visible) {
      setName("");
      setWithStatus(true);
    }
  }, [visible]);

  const create = useSave({
    save: async (input: { name: string; withStatus: boolean }, send) => {
      const fields = defaultCollectionFields(
        {
          title: t`Title`,
          status: t`Status`,
          open: t`Open`,
          inProgress: t`In progress`,
          done: t`Done`,
          notes: t`Notes`,
        },
        input.withStatus,
      );
      return send("collections/create", { name: input.name, fields });
    },
    stale: [rpcQuery("collections/list", {}).queryKey.slice(0, -1)],
    onSaved: (created) => {
      onClose();
      onCreated(created);
    },
    onFailed: (cause) => Alert.alert(t`Could not create list`, errorText(cause, t`Try again.`)),
  });

  const canSave = Boolean(name.trim() && !create.pending);

  function submit() {
    const trimmed = name.trim();
    if (!trimmed || create.pending) return;
    create.run({ name: trimmed, withStatus });
  }

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            paddingTop: Platform.OS === "ios" ? 4 : insets.top + 4,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <SheetBar
          leading={<SheetBarClose label={t`Cancel`} disabled={create.pending} onPress={onClose} />}
          trailing={
            <SheetBarConfirm
              label={t`Create`}
              disabled={!canSave}
              busy={create.pending}
              onPress={submit}
            />
          }
        />
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.heading}>
            {t`New list`}
          </Text>
          <SettingsGroup>
            <SettingsInputRow
              accessibilityLabel={t`Name`}
              autoFocus
              editable={!create.pending}
              maxLength={COLLECTION_NAME_MAX_LENGTH}
              onChangeText={setName}
              onSubmitEditing={submit}
              placeholder={t`Contacts, Deals, Projects`}
              returnKeyType="done"
              value={name}
            />
          </SettingsGroup>
          <SettingsGroup>
            <SettingsSwitch
              label={t`Include status field`}
              value={withStatus}
              disabled={create.pending}
              onChange={setWithStatus}
            />
          </SettingsGroup>
        </ScrollView>
      </View>
    </Modal>
  );
}

export function RecordSheet({
  collection,
  record,
  visible,
  onClose,
  onChanged,
}: {
  collection: Collection;
  record: CollectionRecord | null;
  visible: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const editableFields = collection.fields.filter((field) => field.type !== "relation");
  const primaryField = editableFields.find((field) => field.primary);
  const optionMultiSelectFields = editableFields.filter(
    (field) => field.type === "multi_select" && field.options && field.options.length > 0,
  );
  const regularFields = editableFields.filter(
    (field) => !(field.type === "multi_select" && field.options && field.options.length > 0),
  );
  const [draft, setDraft] = useState(() => createRecordDraft(collection.fields, record?.values));

  useEffect(() => {
    if (visible) {
      setDraft(createRecordDraft(collection.fields, record?.values));
    }
  }, [visible, record, collection.fields]);

  const staleKeys = [
    rpcQuery("collections/records/list", { collectionId: collection.id }).queryKey.slice(0, -1),
    rpcQuery("collections/list", {}).queryKey.slice(0, -1),
  ];

  const save = useSave({
    save: async (nextValues: Record<string, unknown>, send) => {
      await send("collections/records/save", {
        collectionId: collection.id,
        ...(record ? { recordId: record.id } : {}),
        values: nextValues,
      });
    },
    stale: staleKeys,
    onSaved: () => {
      onChanged();
      onClose();
    },
    onFailed: (cause) => Alert.alert(t`Could not save record`, errorText(cause, t`Try again.`)),
  });

  const archive = useSave({
    save: async (recordId: string, send) => {
      await send("collections/records/archive", {
        collectionId: collection.id,
        recordId,
        archived: true,
      });
    },
    stale: staleKeys,
    onSaved: () => {
      onChanged();
      onClose();
    },
    onFailed: (cause) => Alert.alert(t`Could not archive record`, errorText(cause, t`Try again.`)),
  });

  const busy = save.pending || archive.pending;
  const valid = isRecordDraftValid(collection.fields, draft);

  function setFieldValue(fieldId: string, value: unknown) {
    setDraft((prev) => updateRecordDraft(prev, fieldId, value));
  }

  function submit() {
    if (busy || !valid) return;
    const payload = buildRecordSubmitValues(collection.fields, draft, Boolean(record));
    if (record && Object.keys(payload).length === 0) {
      onClose();
      return;
    }
    save.run(payload);
  }

  function confirmArchive() {
    if (!record || busy) return;
    Alert.alert(t`Archive record?`, t`Archived records are hidden from this list.`, [
      { text: t`Cancel`, style: "cancel" },
      { text: t`Archive`, style: "destructive", onPress: () => archive.run(record.id) },
    ]);
  }

  const datePickerAvailable = settingsDateRowAvailable();

  function renderRegularField(field: CollectionField) {
    const raw = draft.values[field.id];
    if (field.type === "boolean") {
      return [
        <SettingsSwitch
          key={field.id}
          label={field.name}
          value={Boolean(raw)}
          disabled={busy}
          onChange={(checked) => setFieldValue(field.id, checked)}
        />,
      ];
    }
    if (field.type === "select" && field.options && field.options.length > 0) {
      return [
        <MenuPicker
          key={field.id}
          label={field.name}
          value={typeof raw === "string" ? raw : ""}
          placeholder={t`Select`}
          disabled={busy}
          choices={field.options.map((opt) => ({ key: opt.id, label: opt.label }))}
          onChange={(next) => setFieldValue(field.id, next)}
        />,
      ];
    }
    if (field.type === "date" && datePickerAvailable) {
      const day =
        typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? raw.trim() : "";
      if (!day) {
        return [
          <SettingsRow
            key={field.id}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => setFieldValue(field.id, dayOfLocalDate(new Date()))}
            title={field.name}
            value={t`Set date`}
          />,
        ];
      }
      return [
        <SettingsDateRow
          key={field.id}
          title={field.name}
          day={day}
          onChange={(picked) => setFieldValue(field.id, picked)}
        />,
        ...(!field.required
          ? [
              <SettingsRow
                key={`${field.id}:clear`}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => setFieldValue(field.id, "")}
                title={t`Clear ${field.name}`}
              />,
            ]
          : []),
      ];
    }
    if (field.type === "multi_select") {
      const list = Array.isArray(raw) ? raw.map(String).join(", ") : "";
      return [
        <SettingsInputRow
          key={field.id}
          accessibilityLabel={field.name}
          editable={!busy}
          placeholder={field.name}
          value={list}
          onChangeText={(text) =>
            setFieldValue(
              field.id,
              text
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            )
          }
        />,
      ];
    }
    return [
      <SettingsInputRow
        key={field.id}
        accessibilityLabel={field.name}
        autoFocus={!record && field.id === primaryField?.id}
        editable={!busy}
        placeholder={field.type === "date" ? `${field.name} (YYYY-MM-DD)` : field.name}
        value={raw === undefined || raw === null ? "" : String(raw)}
        autoCapitalize={field.type === "email" || field.type === "url" ? "none" : "sentences"}
        keyboardType={
          field.type === "number"
            ? "decimal-pad"
            : field.type === "email"
              ? "email-address"
              : field.type === "phone"
                ? "phone-pad"
                : field.type === "url"
                  ? "url"
                  : "default"
        }
        onChangeText={(text) => setFieldValue(field.id, text)}
      />,
    ];
  }

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            paddingTop: Platform.OS === "ios" ? 4 : insets.top + 4,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <SheetBar
          leading={<SheetBarClose label={t`Cancel`} disabled={busy} onPress={onClose} />}
          trailing={
            <SheetBarConfirm
              label={t`Save`}
              disabled={busy || !valid}
              busy={save.pending}
              onPress={submit}
            />
          }
        />
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.heading}>
            {record ? t`Edit record` : t`New record`}
          </Text>
          <SettingsGroup>{regularFields.flatMap(renderRegularField)}</SettingsGroup>
          {optionMultiSelectFields.map((field) => {
            const selected = Array.isArray(draft.values[field.id])
              ? (draft.values[field.id] as unknown[]).map(String)
              : [];
            return (
              <SettingsGroup key={field.id} label={field.name}>
                {(field.options ?? []).map((opt) => (
                  <SettingsSwitch
                    key={opt.id}
                    label={opt.label}
                    value={selected.includes(opt.id)}
                    disabled={busy}
                    onChange={() =>
                      setFieldValue(field.id, toggleMultiSelectOption(selected, opt.id))
                    }
                  />
                ))}
              </SettingsGroup>
            );
          })}
          {record ? (
            <SettingsGroup>
              <SettingsRow
                accessibilityRole="button"
                title={t`Archive record`}
                destructive
                disabled={busy}
                onPress={confirmArchive}
              />
            </SettingsGroup>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

function createStyles() {
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingBottom: 32, gap: 16 },
    heading: {
      fontSize: 22,
      fontWeight: "600",
      color: native.label,
      paddingHorizontal: 4,
      paddingTop: 4,
    },
  });
}
