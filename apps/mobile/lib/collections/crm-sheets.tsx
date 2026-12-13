import { useLingui } from "@lingui/react/macro";
import type { Collection, CollectionField, CollectionRecord } from "@rakazo/contracts";
import {
  COLLECTION_NAME_MAX_LENGTH,
  collectionRetiredOptionIds,
  defaultCollectionFields,
} from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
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
import { isValidCalendarDay } from "../calendar/calendar-event-draft";
import { dayOfLocalDate } from "../native/calendar-day";
import { rpcQuery, useSave } from "../query/query";
import {
  buildRecordSubmitValues,
  createRecordDraft,
  editableRecordFields,
  isRecordDraftValid,
  recordFormSections,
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

  function submit() {
    const trimmed = name.trim();
    if (!trimmed || create.pending) return;
    create.run({ name: trimmed, withStatus });
  }

  return (
    <FormModalSheet
      visible={visible}
      title={t`New list`}
      confirmLabel={t`Create`}
      canConfirm={Boolean(name.trim())}
      busy={create.pending}
      onClose={onClose}
      onConfirm={submit}
    >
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
    </FormModalSheet>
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
  const editableFields = editableRecordFields(collection.fields);
  const primaryField = editableFields.find((field) => field.primary);
  const sections = recordFormSections(collection.fields);
  const [draft, setDraft] = useState(() => createRecordDraft(collection.fields, record?.values));
  const sessionKey = visible ? `${collection.id}:${record?.id ?? "new"}` : null;
  const lastSessionRef = useRef<string | null>(null);
  const latestInitRef = useRef({ fields: collection.fields, values: record?.values });
  latestInitRef.current = { fields: collection.fields, values: record?.values };

  useEffect(() => {
    if (sessionKey === lastSessionRef.current) return;
    lastSessionRef.current = sessionKey;
    if (sessionKey !== null) {
      setDraft(createRecordDraft(latestInitRef.current.fields, latestInitRef.current.values));
    }
  }, [sessionKey]);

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

  const remove = useSave({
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
    onFailed: (cause) => Alert.alert(t`Could not delete record`, errorText(cause, t`Try again.`)),
  });

  const busy = save.pending || remove.pending;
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

  function confirmDelete() {
    if (!record || busy) return;
    Alert.alert(t`Delete record?`, t`This removes the record from this list.`, [
      { text: t`Cancel`, style: "cancel" },
      { text: t`Delete`, style: "destructive", onPress: () => remove.run(record.id) },
    ]);
  }

  const datePickerAvailable = settingsDateRowAvailable();

  function renderRegularField(field: CollectionField) {
    const raw = Object.hasOwn(draft.values, field.id) ? draft.values[field.id] : undefined;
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
      const choices = [
        ...(!field.required ? [{ key: "", label: t`None` }] : []),
        ...field.options.map((opt) => ({ key: opt.id, label: opt.label })),
        // A choice the record holds that the field no longer offers, so it shows and can be changed.
        ...collectionRetiredOptionIds(field, raw).map((id) => ({
          key: id,
          label: t`Removed choice`,
        })),
      ];
      return [
        <MenuPicker
          key={field.id}
          label={field.name}
          value={typeof raw === "string" ? raw : ""}
          placeholder={t`Select`}
          disabled={busy}
          choices={choices}
          onChange={(next) => setFieldValue(field.id, next)}
        />,
      ];
    }
    if (field.type === "date" && datePickerAvailable) {
      const day = typeof raw === "string" && isValidCalendarDay(raw) ? raw.trim() : "";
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
      const text =
        typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map(String).join(", ") : "";
      return [
        <SettingsInputRow
          key={field.id}
          accessibilityLabel={field.name}
          editable={!busy}
          placeholder={field.name}
          value={text}
          onChangeText={(next) => setFieldValue(field.id, next)}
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
    <FormModalSheet
      visible={visible}
      title={record ? t`Edit record` : t`New record`}
      confirmLabel={t`Save`}
      canConfirm={valid}
      busy={busy}
      onClose={onClose}
      onConfirm={submit}
    >
      {sections.map((section) => {
        if (section.kind === "fields") {
          return (
            <SettingsGroup key={section.key}>
              {section.fields.flatMap(renderRegularField)}
            </SettingsGroup>
          );
        }
        const field = section.field;
        const raw = Object.hasOwn(draft.values, field.id) ? draft.values[field.id] : undefined;
        const selected = Array.isArray(raw) ? raw.map(String) : [];
        return (
          <SettingsGroup key={section.key} label={field.name}>
            {(field.options ?? []).map((opt) => (
              <SettingsSwitch
                key={opt.id}
                label={opt.label}
                value={selected.includes(opt.id)}
                disabled={busy}
                onChange={() => setFieldValue(field.id, toggleMultiSelectOption(selected, opt.id))}
              />
            ))}
            {collectionRetiredOptionIds(field, selected).map((id) => (
              <SettingsSwitch
                key={`retired:${id}`}
                label={t`Removed choice`}
                value
                disabled={busy}
                onChange={() => setFieldValue(field.id, toggleMultiSelectOption(selected, id))}
              />
            ))}
          </SettingsGroup>
        );
      })}
      {record ? (
        <SettingsGroup>
          <SettingsRow
            accessibilityRole="button"
            title={t`Delete record`}
            destructive
            disabled={busy}
            onPress={confirmDelete}
          />
        </SettingsGroup>
      ) : null}
    </FormModalSheet>
  );
}
