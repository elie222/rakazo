import { useLingui } from "@lingui/react/macro";
import type { Collection, CollectionFieldDraft, CollectionFieldType } from "@rakazo/contracts";
import {
  collectionFieldDrafts,
  collectionFieldHasOptions,
  collectionFieldsFromDrafts,
  collectionFieldsProblem,
  collectionViewsForFields,
  EDITABLE_COLLECTION_FIELD_TYPES,
  moveCollectionFieldDraft,
} from "@rakazo/contracts";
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

const MAX_FIELDS = 60;

/** Add, rename, reorder and remove a CRM list's fields. */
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

  useEffect(() => {
    if (visible) setDrafts(collectionFieldDrafts(collection.fields));
  }, [visible, collection.fields]);

  const typeLabels: Record<CollectionFieldType, string> = {
    text: t`Text`,
    number: t`Number`,
    select: t`Choice`,
    multi_select: t`Multiple choices`,
    boolean: t`Checkbox`,
    date: t`Date`,
    url: t`Link`,
    email: t`Email`,
    phone: t`Phone`,
    relation: t`Link to list`,
  };

  const save = useSave({
    save: async (input: CollectionFieldDraft[], send) => {
      const fields = collectionFieldsFromDrafts(input, collection.fields);
      await send("collections/update", {
        collectionId: collection.id,
        fields,
        views: collectionViewsForFields(collection.views, fields),
      });
    },
    stale: [
      rpcQuery("collections/list", {}).queryKey.slice(0, -1),
      rpcQuery("collections/records/list", { collectionId: collection.id }).queryKey.slice(0, -1),
    ],
    onSaved: () => onClose(),
    onFailed: (cause) => Alert.alert(t`Could not save fields`, errorText(cause, t`Try again.`)),
  });

  const problem = collectionFieldsProblem(drafts.map((draft) => draft.field));
  const busy = save.pending;

  function update(index: number, change: (draft: CollectionFieldDraft) => CollectionFieldDraft) {
    setDrafts((current) => current.map((draft, at) => (at === index ? change(draft) : draft)));
  }

  function addField() {
    nextKey.current += 1;
    setDrafts((current) => [
      ...current,
      {
        key: `new:${nextKey.current}`,
        field: { id: "", name: "", type: "text" },
        options: "",
        added: true,
      },
    ]);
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
                update(index, (current) => ({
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
                  label: typeLabels[type],
                }))}
                onChange={(type) =>
                  update(index, (current) => ({
                    ...current,
                    field: { ...current.field, type: type as CollectionFieldType },
                  }))
                }
              />
            ) : (
              <SettingsRow title={t`Type`} value={typeLabels[draft.field.type]} />
            )}
            {collectionFieldHasOptions(draft.field.type) ? (
              <SettingsInputRow
                accessibilityLabel={t`Choices for ${name}, one per line`}
                editable={!busy}
                multiline
                placeholder={t`One choice per line`}
                value={draft.options}
                onChangeText={(text) => update(index, (current) => ({ ...current, options: text }))}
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
            {draft.field.primary ? null : (
              <SettingsRow
                accessibilityRole="button"
                destructive
                disabled={busy}
                title={t`Remove field`}
                onPress={() => setDrafts((current) => current.filter((_, at) => at !== index))}
              />
            )}
          </SettingsGroup>
        );
      })}
      <SettingsGroup
        footer={
          problem === "duplicateName"
            ? t`Two fields have the same name.`
            : t`Records keep the values of a removed field, but the list no longer shows them.`
        }
      >
        <SettingsRow
          accessibilityRole="button"
          disabled={busy || drafts.length >= MAX_FIELDS}
          title={t`Add field`}
          tinted
          onPress={addField}
        />
      </SettingsGroup>
    </FormModalSheet>
  );
}
