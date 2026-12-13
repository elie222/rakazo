import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Collection,
  CollectionField,
  CollectionFieldDraft,
  CollectionFieldType,
} from "@rakazo/contracts";
import {
  collectionFieldDrafts,
  collectionFieldHasOptions,
  collectionFieldsFromDrafts,
  collectionFieldsProblem,
  collectionViewsForFields,
  EDITABLE_COLLECTION_FIELD_TYPES,
  moveCollectionFieldDraft,
} from "@rakazo/contracts";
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
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { useSave } from "../../lib/query/query";

/** Add, rename, reorder and remove a list's fields, and edit select options. */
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
  const [nextKey, setNextKey] = useState(0);

  useEffect(() => {
    if (open) setRows(collectionFieldDrafts(collection.fields));
  }, [open, collection.fields]);

  const typeLabel = (type: CollectionFieldType) =>
    ({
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
    })[type];

  const fields = collectionFieldsFromDrafts(rows, collection.fields);
  const problem = collectionFieldsProblem(fields);
  // An unnamed new field only disables Save; its empty box already says what is missing.
  const problemText = problem === "duplicateName" ? t`Two fields have the same name.` : null;

  const save = useSave({
    save: (_: undefined, client) =>
      client.collections.update({
        collectionId: collection.id,
        fields,
        views: collectionViewsForFields(collection.views, fields),
      }),
    failed: t`Could not save fields`,
    onSaved: (saved) => {
      toast.success(t`Saved`);
      onOpenChange(false);
      onSaved(saved);
    },
  });

  function change(
    key: string,
    patch: Partial<Omit<CollectionFieldDraft, "field">> & { field?: Partial<CollectionField> },
  ) {
    setRows((current) =>
      current.map((row) =>
        row.key === key ? { ...row, ...patch, field: { ...row.field, ...patch.field } } : row,
      ),
    );
  }
  function move(index: number, by: -1 | 1) {
    setRows((current) => moveCollectionFieldDraft(current, index, by));
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
            if (!problem && !save.pending) save.run(undefined);
          }}
        >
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
                    onChange={(event) => change(row.key, { field: { name: event.target.value } })}
                  />
                  <IconTooltip label={t`Move up`}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t`Move ${row.field.name} up`}
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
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
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown aria-hidden="true" />
                    </Button>
                  </IconTooltip>
                  {row.field.primary ? null : (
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
                    onValueChange={(type) => change(row.key, { field: { type } })}
                    options={EDITABLE_COLLECTION_FIELD_TYPES.map((type) => ({
                      value: type,
                      label: typeLabel(type),
                    }))}
                  />
                ) : (
                  <div>
                    <Badge variant="secondary">{typeLabel(row.field.type)}</Badge>
                  </div>
                )}
                {collectionFieldHasOptions(row.field.type) ? (
                  <Textarea
                    aria-label={t`Options for ${row.field.name}, one per line`}
                    placeholder={t`One option per line`}
                    rows={3}
                    value={row.options}
                    onChange={(event) => change(row.key, { options: event.target.value })}
                  />
                ) : null}
              </li>
            ))}
          </ul>
          <div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={rows.length >= 60}
              onClick={() => {
                const key = `new-${nextKey}`;
                setNextKey(nextKey + 1);
                setRows((current) => [
                  ...current,
                  { key, field: { id: key, name: "", type: "text" }, options: "", added: true },
                ]);
              }}
            >
              <Plus data-icon="inline-start" aria-hidden="true" />
              <Trans>Add field</Trans>
            </Button>
          </div>
          {problemText ? <Notice tone="error">{problemText}</Notice> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={Boolean(problem) || save.pending}>
              <Trans>Save</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
