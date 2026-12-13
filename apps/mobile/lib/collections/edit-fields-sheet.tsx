import { useLingui } from "@lingui/react/macro";
import type { Collection, CollectionFieldDraft, CollectionFieldType } from "@rakazo/contracts";
import {
  COLLECTION_FIELD_OPTIONS_MAX,
  COLLECTION_FIELDS_MAX,
  collectionFieldDrafts,
  collectionFieldHasOptions,
  collectionFieldsFromDrafts,
  collectionFieldsProblem,
  EDITABLE_COLLECTION_FIELD_TYPES,
  moveCollectionFieldDraft,
} from "@rakazo/contracts";
import { collectionFieldTypeLabel } from "@rakazo/i18n/collection-field";
import { useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../../components/settings/settings-group";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../api/user-error";
import { rpcQuery, useSave } from "../query/query";

/** Add, rename, reorder and remove a CRM list's fields, and edit their choices. */
export function EditFieldsSheet({
  collection,
  visible,
  onClose,
}: {
  collection: Collection;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [drafts, setDrafts] = useState<CollectionFieldDraft[]>(() =>
    collectionFieldDrafts(collection.fields),
  );
  const nextKey = useRef(0);
  const newKey = () => `new:${++nextKey.current}`;

  // Start from the saved fields each time the sheet opens; a refresh while it is open must not
  // throw away the person's edits.
  const latestFields = useRef(collection.fields);
  latestFields.current = collection.fields;
  useEffect(() => {
    if (visible) setDrafts(collectionFieldDrafts(latestFields.current));
  }, [visible]);

  const save = useSave({
    save: async (input: CollectionFieldDraft[], send) => {
      await send("collections/update", {
        collectionId: collection.id,
        fields: collectionFieldsFromDrafts(input, collection.fields),
      });
    },
    stale: [
      rpcQuery("collections/list", {}).queryKey.slice(0, -1),
      rpcQuery("collections/records/list", { collectionId: collection.id }).queryKey.slice(0, -1),
    ],
    onSaved: () => onClose(),
    onFailed: (cause) => Alert.alert(t`Could not save fields`, errorText(cause, t`Try again.`)),
  });

  const problem = collectionFieldsProblem(collectionFieldsFromDrafts(drafts, collection.fields));
  const busy = save.pending;

  function update(key: string, change: (draft: CollectionFieldDraft) => CollectionFieldDraft) {
    setDrafts((current) => current.map((draft) => (draft.key === key ? change(draft) : draft)));
  }

  return (
    <FormModalSheet
      visible={visible}
      title={t`Edit fields`}
      confirmLabel={t`Save`}
      canConfirm={problem === null}
      busy={busy}
      onClose={onClose}
      onConfirm={() => {
        if (problem === null && !busy) save.run(drafts);
      }}
    >
      {drafts.map((draft, index) => {
        const name = draft.field.name.trim() || t`New field`;
        const removable = !draft.field.primary && draft.field.type !== "relation";
        return (
          <SettingsGroup
            key={draft.key}
            label={name}
            footer={draft.field.primary ? t`This field names each record.` : undefined}
          >
            <SettingsInputRow
              accessibilityLabel={t`Field name`}
              autoFocus={draft.added}
              editable={!busy}
              maxLength={80}
              placeholder={t`Field name`}
              value={draft.field.name}
              onChangeText={(text) =>
                update(draft.key, (current) => ({
                  ...current,
                  field: { ...current.field, name: text },
                }))
              }
            />
            {draft.added ? (
              <MenuPicker
                label={t`Type`}
                value={draft.field.type}
                disabled={busy}
                choices={EDITABLE_COLLECTION_FIELD_TYPES.map((type) => ({
                  key: type,
                  label: collectionFieldTypeLabel(type),
                }))}
                onChange={(type) =>
                  update(draft.key, (current) => ({
                    ...current,
                    field: { ...current.field, type: type as CollectionFieldType },
                  }))
                }
              />
            ) : (
              <SettingsRow title={t`Type`} value={collectionFieldTypeLabel(draft.field.type)} />
            )}
            {collectionFieldHasOptions(draft.field.type)
              ? draft.options.flatMap((choice) => [
                  <SettingsInputRow
                    key={choice.key}
                    accessibilityLabel={t`Choice for ${name}`}
                    autoFocus={!choice.option && choice.label === ""}
                    editable={!busy}
                    maxLength={80}
                    placeholder={t`Choice`}
                    value={choice.label}
                    onChangeText={(text) =>
                      update(draft.key, (current) => ({
                        ...current,
                        options: current.options.map((entry) =>
                          entry.key === choice.key ? { ...entry, label: text } : entry,
                        ),
                      }))
                    }
                  />,
                  <SettingsRow
                    key={`${choice.key}:remove`}
                    accessibilityRole="button"
                    destructive
                    disabled={busy}
                    title={t`Remove choice ${choice.label.trim() || t`Choice`}`}
                    onPress={() =>
                      update(draft.key, (current) => ({
                        ...current,
                        options: current.options.filter((entry) => entry.key !== choice.key),
                      }))
                    }
                  />,
                ])
              : null}
            {collectionFieldHasOptions(draft.field.type) ? (
              <SettingsRow
                accessibilityRole="button"
                disabled={busy || draft.options.length >= COLLECTION_FIELD_OPTIONS_MAX}
                tinted
                title={t`Add choice`}
                onPress={() => {
                  const key = newKey();
                  update(draft.key, (current) => ({
                    ...current,
                    options: [...current.options, { key, label: "" }],
                  }));
                }}
              />
            ) : null}
            {index > 0 ? (
              <SettingsRow
                accessibilityRole="button"
                disabled={busy}
                title={t`Move up`}
                onPress={() => setDrafts((current) => moveCollectionFieldDraft(current, index, -1))}
              />
            ) : null}
            {index < drafts.length - 1 ? (
              <SettingsRow
                accessibilityRole="button"
                disabled={busy}
                title={t`Move down`}
                onPress={() => setDrafts((current) => moveCollectionFieldDraft(current, index, 1))}
              />
            ) : null}
            {removable ? (
              <SettingsRow
                accessibilityRole="button"
                destructive
                disabled={busy}
                title={t`Remove field`}
                onPress={() =>
                  setDrafts((current) => current.filter((entry) => entry.key !== draft.key))
                }
              />
            ) : null}
          </SettingsGroup>
        );
      })}
      <SettingsGroup
        footer={
          problem === "duplicateName"
            ? t`Two fields have the same name.`
            : problem === "duplicateChoice"
              ? t`A field has the same choice twice.`
              : t`Records keep the values of a removed field, but the list no longer shows them.`
        }
      >
        <SettingsRow
          accessibilityRole="button"
          disabled={busy || drafts.length >= COLLECTION_FIELDS_MAX}
          title={t`Add field`}
          tinted
          onPress={() => {
            const key = newKey();
            setDrafts((current) => [
              ...current,
              { key, field: { id: "", name: "", type: "text" }, options: [], added: true },
            ]);
          }}
        />
      </SettingsGroup>
    </FormModalSheet>
  );
}
