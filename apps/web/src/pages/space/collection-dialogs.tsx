import { Trans, useLingui } from "@lingui/react/macro";
import type { Collection, CollectionField, CollectionRecord } from "@rakazo/contracts";
import { defaultCollectionFields } from "@rakazo/contracts";
import { collectionRecordTitle, formatEntryDetails, formatFieldValue } from "@rakazo/core";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  Input,
  OptionSelect,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Switch,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { IconTooltip } from "../../components/IconTooltip";
import { fieldDateKey } from "../../components/views/record-format";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function CreateCollectionDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (collection: Collection) => void;
}) {
  const { t } = useLingui();
  const [name, setName] = useState("");
  const [withStatus, setWithStatus] = useState(true);

  const create = useSave({
    save: async (_: undefined, client) => {
      const fields = defaultCollectionFields(
        {
          title: t`Title`,
          status: t`Status`,
          open: t`Open`,
          inProgress: t`In progress`,
          done: t`Done`,
          notes: t`Notes`,
        },
        withStatus,
      );
      return client.collections.create({ name: name.trim(), fields });
    },
    failed: t`Could not create list`,
    onSaved: (created) => {
      toast.success(t`Saved`);
      setName("");
      onOpenChange(false);
      onCreated(created);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>New list</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) return;
            create.run(undefined);
          }}
        >
          <fieldset className="min-w-0" disabled={create.pending}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="col-new-name">
                  <Trans>Name</Trans>
                </FieldLabel>
                <Input
                  id="col-new-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t`Contacts, Deals, Projects`}
                  required
                />
              </Field>
              <Field orientation="horizontal">
                <FieldLabel htmlFor="col-new-status">
                  <Trans>Include status field</Trans>
                </FieldLabel>
                <Switch id="col-new-status" checked={withStatus} onCheckedChange={setWithStatus} />
              </Field>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" disabled={create.pending || !name.trim()}>
                  <Trans>Create</Trans>
                </Button>
              </DialogFooter>
            </FieldGroup>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CreateRecordDialog({
  collection,
  open,
  onOpenChange,
  onSaved,
}: {
  collection: Collection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const [values, setValues] = useState<Record<string, unknown>>({});

  useEffect(() => {
    if (!open) setValues({});
  }, [open]);

  const save = useSave({
    save: async (_: undefined, client) => {
      await client.collections.records.save({
        collectionId: collection.id,
        values,
      });
    },
    failed: t`Could not save record`,
    onSaved: () => {
      toast.success(t`Saved`);
      onOpenChange(false);
      onSaved();
    },
  });

  const editableFields = collection.fields.filter((f) => f.type !== "relation");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>New record</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            save.run(undefined);
          }}
        >
          <fieldset className="min-w-0" disabled={save.pending}>
            <FieldGroup>
              {editableFields.map((field) => (
                <RecordFieldEditor
                  key={field.id}
                  field={field}
                  value={values[field.id]}
                  onChange={(val) => setValues((prev) => ({ ...prev, [field.id]: val }))}
                />
              ))}
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" disabled={save.pending}>
                  <Trans>Save</Trans>
                </Button>
              </DialogFooter>
            </FieldGroup>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Keeps the typed text, since the list drops a comma or space before the next item is typed. */
function ListInput({
  id,
  value,
  onChange,
  required,
}: {
  id: string;
  value: string[];
  onChange: (value: string[]) => void;
  required?: boolean;
}) {
  const [text, setText] = useState(value.join(", "));
  return (
    <Input
      id={id}
      type="text"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(
          e.target.value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean),
        );
      }}
      required={required}
    />
  );
}

function RecordFieldEditor({
  field,
  value,
  onChange,
}: {
  field: CollectionField;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const { t } = useLingui();
  const id = `rec-field-${field.id}`;
  if (field.type === "boolean") {
    return (
      <Field orientation="horizontal">
        <FieldLabel htmlFor={id}>{field.name}</FieldLabel>
        <Switch id={id} checked={Boolean(value)} onCheckedChange={(checked) => onChange(checked)} />
      </Field>
    );
  }
  if (field.type === "select" && field.options && field.options.length > 0) {
    return (
      <Field>
        <FieldLabel htmlFor={id}>{field.name}</FieldLabel>
        <OptionSelect
          id={id}
          value={typeof value === "string" ? value : ""}
          onValueChange={(next) => onChange(next ?? "")}
          // A placeholder would show in place of "None", so only a required choice has one.
          placeholder={field.required ? t`Select` : undefined}
          options={[
            ...(field.required ? [] : [{ value: "", label: t`None` }]),
            ...field.options.map((opt) => ({ value: opt.id, label: opt.label })),
          ]}
        />
      </Field>
    );
  }
  if (field.type === "multi_select" && field.options && field.options.length > 0) {
    const selected = Array.isArray(value) ? value.map(String) : [];
    const selectedSet = new Set(selected);
    return (
      <Field>
        <FieldLabel>{field.name}</FieldLabel>
        <fieldset className="flex flex-wrap gap-1.5 border-0 p-0" aria-label={field.name}>
          {field.options.map((opt) => {
            const active = selectedSet.has(opt.id);
            return (
              <Button
                key={opt.id}
                type="button"
                size="sm"
                variant={active ? "default" : "secondary"}
                aria-pressed={active}
                onClick={() => {
                  const next = active
                    ? selected.filter((item) => item !== opt.id)
                    : [...selected, opt.id];
                  onChange(next);
                }}
              >
                {opt.label}
              </Button>
            );
          })}
        </fieldset>
      </Field>
    );
  }
  if (field.type === "multi_select") {
    const selected = Array.isArray(value) ? value.map(String) : [];
    return (
      <Field>
        <FieldLabel htmlFor={id}>{field.name}</FieldLabel>
        <ListInput id={id} value={selected} onChange={onChange} required={field.required} />
      </Field>
    );
  }
  const day = field.type === "date" && typeof value === "string" ? fieldDateKey(value) : null;
  return (
    <Field>
      <FieldLabel htmlFor={id}>{field.name}</FieldLabel>
      <Input
        id={id}
        type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
        value={value === undefined || value === null ? "" : (day ?? String(value))}
        // A number stays as typed, so "1.0" is not rewritten to "1"; the server parses it.
        onChange={(e) => onChange(e.target.value)}
        required={field.required}
      />
    </Field>
  );
}

export function RecordDetailSheet({
  collection,
  record,
  onClose,
  onChanged,
  onNavigateRecord,
}: {
  collection: Collection;
  record: CollectionRecord;
  onClose: () => void;
  onChanged: () => void;
  onNavigateRecord: (collectionId: string, recordId: string) => void;
}) {
  const { t, i18n } = useLingui();
  const queries = useSpaceQueries();
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dirtyValues, setDirtyValues] = useState<Record<string, unknown>>({});

  useEffect(() => {
    setDirtyValues({});
    setEditing(false);
    setConfirmDelete(false);
  }, [record.id]);

  const relationsQuery = useQuery(
    queries.collections.records.relations.queryOptions({
      input: { collectionId: collection.id, recordId: record.id },
    }),
  );
  const activitiesQuery = useQuery(
    queries.collections.records.activities.queryOptions({
      input: { collectionId: collection.id, recordId: record.id },
    }),
  );

  const save = useSave({
    save: async (_: undefined, client) => {
      await client.collections.records.save({
        collectionId: collection.id,
        recordId: record.id,
        values: dirtyValues,
      });
    },
    failed: t`Could not save record`,
    onSaved: () => {
      toast.success(t`Saved`);
      setDirtyValues({});
      setEditing(false);
      onChanged();
    },
  });

  const remove = useSave({
    save: async (_: undefined, client) => {
      await client.collections.records.archive({
        collectionId: collection.id,
        recordId: record.id,
        archived: true,
      });
    },
    failed: t`Could not delete record`,
    onSaved: () => {
      setConfirmDelete(false);
      toast.success(t`Deleted`);
      onClose();
      onChanged();
    },
  });

  const title = collectionRecordTitle(collection.fields, record, t`Untitled`);
  const displayFields = collection.fields.filter((f) => f.type !== "relation");
  const relations = relationsQuery.data ?? [];
  const activities = activitiesQuery.data ?? [];

  return (
    <>
      <Sheet open onOpenChange={(open) => !open && onClose()}>
        <SheetContent className="flex flex-col gap-5 overflow-y-auto p-6">
          <SheetHeader className="flex flex-row items-center justify-between gap-2 p-0 pr-8">
            <SheetTitle className="truncate">{title}</SheetTitle>
            {!editing ? (
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
                  <Pencil data-icon="inline-start" aria-hidden="true" />
                  <Trans>Edit</Trans>
                </Button>
                <IconTooltip label={t`Delete record`}>
                  <Button
                    variant="destructive-ghost"
                    size="icon-sm"
                    aria-label={t`Delete record`}
                    disabled={remove.pending}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </IconTooltip>
              </div>
            ) : null}
          </SheetHeader>

          {!editing ? (
            <div className="flex flex-col gap-5">
              <dl className="divide-y divide-border rounded-xl border border-border bg-card">
                {displayFields.map((field) => {
                  const formatted = formatFieldValue(field, record.values[field.id], t`Yes`, t`No`);
                  return (
                    <div
                      key={field.id}
                      className="flex items-baseline justify-between gap-4 px-4 py-3"
                    >
                      <dt className="text-label text-muted-foreground">{field.name}</dt>
                      <dd className="min-w-0 truncate text-end text-body text-foreground">
                        {formatted || <span className="text-muted-foreground">-</span>}
                      </dd>
                    </div>
                  );
                })}
                {record.startsAt ? (
                  <div className="flex items-baseline justify-between gap-4 px-4 py-3">
                    <dt className="text-label text-muted-foreground">
                      <Trans>Date</Trans>
                    </dt>
                    <dd className="flex flex-wrap justify-end gap-x-2 text-end text-body tabular-nums text-foreground">
                      {formatEntryDetails(
                        { ...record, startsAt: record.startsAt },
                        t`All day`,
                        i18n.locale,
                      ).map((label) => (
                        <span key={label}>{label}</span>
                      ))}
                    </dd>
                  </div>
                ) : null}
              </dl>

              {relations.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="text-label font-medium text-muted-foreground">
                    <Trans>Linked records</Trans>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {relations.map((link) => (
                      <button
                        key={`${link.direction}:${link.fieldId}:${link.recordId}`}
                        type="button"
                        onClick={() => onNavigateRecord(link.collectionId, link.recordId)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 py-1 text-body-sm text-foreground transition-colors hover:bg-accent"
                      >
                        <span className="truncate">{link.title}</span>
                        <Badge variant="secondary">{link.collectionName}</Badge>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {activities.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="text-label font-medium text-muted-foreground">
                    <Trans>Activity</Trans>
                  </div>
                  <div className="divide-y divide-border rounded-xl border border-border bg-card">
                    {activities.slice(0, 10).map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 px-4 py-2.5 text-body-sm"
                      >
                        <span className="truncate text-foreground">{item.kind}</span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {new Date(item.occurredAt).toLocaleDateString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                save.run(undefined);
              }}
            >
              <fieldset className="min-w-0" disabled={save.pending}>
                <FieldGroup>
                  {displayFields.map((field) => (
                    <RecordFieldEditor
                      key={field.id}
                      field={field}
                      value={
                        field.id in dirtyValues ? dirtyValues[field.id] : record.values[field.id]
                      }
                      onChange={(val) => setDirtyValues((prev) => ({ ...prev, [field.id]: val }))}
                    />
                  ))}
                  <FormActions
                    className="pt-2"
                    destructive={
                      <Button
                        type="button"
                        variant="destructive-secondary"
                        size="sm"
                        disabled={remove.pending}
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 data-icon="inline-start" aria-hidden="true" />
                        <Trans>Delete</Trans>
                      </Button>
                    }
                  >
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setDirtyValues({});
                        setEditing(false);
                      }}
                    >
                      <Trans>Cancel</Trans>
                    </Button>
                    <Button type="submit" disabled={save.pending}>
                      <Trans>Save</Trans>
                    </Button>
                  </FormActions>
                </FieldGroup>
              </fieldset>
            </form>
          )}
        </SheetContent>
      </Sheet>

      <ConfirmDialog
        open={confirmDelete}
        onCancel={() => setConfirmDelete(false)}
        title={<Trans>Delete record?</Trans>}
        description={<Trans>This removes the record from this list.</Trans>}
        confirmLabel={<Trans>Delete</Trans>}
        busy={remove.pending}
        onConfirm={() => remove.run(undefined)}
      />
    </>
  );
}
