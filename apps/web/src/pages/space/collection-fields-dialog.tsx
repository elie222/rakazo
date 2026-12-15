import { Trans, useLingui } from "@lingui/react/macro";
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
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
  toast,
} from "@rakazo/ui-web";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { useSave } from "../../lib/query/query";

/** Add, rename, reorder and remove a list's fields, and edit their choices. */
export function EditFieldsDialog({
  collection,
  open,
  onOpenChange,
  onSaved,
}: {
  collection: Collection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (collection: Collection) => void;
}) {
  const { t } = useLingui();
  const [rows, setRows] = useState<CollectionFieldDraft[]>(() =>
    collectionFieldDrafts(collection.fields),
  );
  const nextKey = useRef(0);
  const newKey = () => `new:${++nextKey.current}`;

  // Start from the saved fields each time the dialog opens; a refresh while it is open must not
  // throw away the person's edits.
  const latestFields = useRef(collection.fields);
  latestFields.current = collection.fields;
  useEffect(() => {
    if (open) setRows(collectionFieldDrafts(latestFields.current));
  }, [open]);

  const fields = collectionFieldsFromDrafts(rows, collection.fields);
  const problem = collectionFieldsProblem(fields);
  // An empty name only disables Save, since its empty box already shows what is missing.
  const problemText =
    problem === "duplicateName"
      ? t`Two fields have the same name.`
      : problem === "duplicateChoice"
        ? t`A field has the same choice twice.`
        : null;

  const save = useSave({
    save: (_: undefined, client) =>
      client.collections.update({ collectionId: collection.id, fields }),
    failed: t`Could not save fields`,
    onSaved: (saved) => {
      toast.success(t`Saved`);
      onOpenChange(false);
      onSaved(saved);
    },
  });
  const busy = save.pending;

  function updateRow(key: string, change: (row: CollectionFieldDraft) => CollectionFieldDraft) {
    setRows((current) => current.map((row) => (row.key === key ? change(row) : row)));
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg" data-testid="collection-fields-dialog">
        <DialogHeader>
          <DialogTitle>
            <Trans>Edit fields</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Records keep the values of a removed field, but the list no longer shows them.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!problem && !busy) save.run(undefined);
          }}
        >
          <fieldset disabled={busy} className="contents">
            <ul className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
              {rows.map((row, index) => (
                <li
                  key={row.key}
                  className="flex flex-col gap-2 rounded-md border p-3"
                  data-testid="collection-field-row"
                >
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={t`Field name`}
                      placeholder={t`Field name`}
                      autoFocus={row.added}
                      value={row.field.name}
                      maxLength={80}
                      onChange={(event) => {
                        const name = event.target.value;
                        updateRow(row.key, (current) => ({
                          ...current,
                          field: { ...current.field, name },
                        }));
                      }}
                    />
                    <IconTooltip label={t`Move up`}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t`Move ${row.field.name} up`}
                        disabled={index === 0}
                        onClick={() =>
                          setRows((current) => moveCollectionFieldDraft(current, index, -1))
                        }
                      >
                        <ArrowUp aria-hidden="true" />
                      </Button>
                    </IconTooltip>
                    <IconTooltip label={t`Move down`}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t`Move ${row.field.name} down`}
                        disabled={index === rows.length - 1}
                        onClick={() =>
                          setRows((current) => moveCollectionFieldDraft(current, index, 1))
                        }
                      >
                        <ArrowDown aria-hidden="true" />
                      </Button>
                    </IconTooltip>
                    {/* The record's name and links to other lists stay; removing a link field
                        would leave its links showing on both lists. */}
                    {row.field.primary || row.field.type === "relation" ? null : (
                      <IconTooltip label={t`Remove field`}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={t`Remove ${row.field.name}`}
                          onClick={() =>
                            setRows((current) => current.filter((entry) => entry.key !== row.key))
                          }
                        >
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </IconTooltip>
                    )}
                  </div>
                  {row.added ? (
                    <OptionSelect
                      aria-label={t`Field type`}
                      value={row.field.type}
                      onValueChange={(type: CollectionFieldType) =>
                        updateRow(row.key, (current) => ({
                          ...current,
                          field: { ...current.field, type },
                        }))
                      }
                      options={EDITABLE_COLLECTION_FIELD_TYPES.map((type) => ({
                        value: type,
                        label: collectionFieldTypeLabel(type),
                      }))}
                    />
                  ) : (
                    <div>
                      <Badge variant="secondary">{collectionFieldTypeLabel(row.field.type)}</Badge>
                    </div>
                  )}
                  {collectionFieldHasOptions(row.field.type) ? (
                    <div className="flex flex-col gap-1.5" data-testid="collection-field-choices">
                      {row.options.map((choice) => (
                        <div key={choice.key} className="flex items-center gap-2">
                          <Input
                            aria-label={t`Choice for ${row.field.name}`}
                            placeholder={t`Choice`}
                            autoFocus={!choice.option && choice.label === ""}
                            value={choice.label}
                            maxLength={80}
                            onChange={(event) => {
                              const label = event.target.value;
                              updateRow(row.key, (current) => ({
                                ...current,
                                options: current.options.map((entry) =>
                                  entry.key === choice.key ? { ...entry, label } : entry,
                                ),
                              }));
                            }}
                          />
                          <IconTooltip label={t`Remove choice`}>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={t`Remove choice ${choice.label}`}
                              onClick={() =>
                                updateRow(row.key, (current) => ({
                                  ...current,
                                  options: current.options.filter(
                                    (entry) => entry.key !== choice.key,
                                  ),
                                }))
                              }
                            >
                              <X aria-hidden="true" />
                            </Button>
                          </IconTooltip>
                        </div>
                      ))}
                      <div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={row.options.length >= COLLECTION_FIELD_OPTIONS_MAX}
                          onClick={() => {
                            const key = newKey();
                            updateRow(row.key, (current) => ({
                              ...current,
                              options: [...current.options, { key, label: "" }],
                            }));
                          }}
                        >
                          <Plus data-icon="inline-start" aria-hidden="true" />
                          <Trans>Add choice</Trans>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            <div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={rows.length >= COLLECTION_FIELDS_MAX}
                onClick={() => {
                  const key = newKey();
                  setRows((current) => [
                    ...current,
                    { key, field: { id: "", name: "", type: "text" }, options: [], added: true },
                  ]);
                }}
              >
                <Plus data-icon="inline-start" aria-hidden="true" />
                <Trans>Add field</Trans>
              </Button>
            </div>
          </fieldset>
          {problemText ? <Notice tone="error">{problemText}</Notice> : null}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={Boolean(problem) || busy}>
              <Trans>Save</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
