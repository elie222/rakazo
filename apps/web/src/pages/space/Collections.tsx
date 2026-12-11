import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Collection,
  CollectionField,
  CollectionRecord,
  CollectionViewType,
} from "@rakazo/contracts";
import { CALENDAR_COLLECTION_KIND, defaultCollectionFields } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import {
  Badge,
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  Input,
  ListSearchInput,
  OptionSelect,
  SectionHeading,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Spinner,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  List,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SquareKanban,
  Table2,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { CollectionBoardView } from "../../components/views/board-view";
import { CollectionCalendarView } from "../../components/views/calendar-view";
import { CollectionListView } from "../../components/views/list-view";
import { collectionRecordTitle, formatFieldValue } from "../../components/views/record-format";
import { CollectionTableView } from "../../components/views/table-view";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";

export function CollectionsPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const navigate = useNavigate();
  const { collectionId } = useParams<{ collectionId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const recordParam = searchParams.get("record");
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [creatingRecord, setCreatingRecord] = useState(false);
  const [confirmDeleteCollection, setConfirmDeleteCollection] = useState(false);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(recordParam);
  const [viewType, setViewType] = useState<CollectionViewType>("table");
  const [search, setSearch] = useState("");
  const currentCollectionIdRef = useRef(collectionId);
  currentCollectionIdRef.current = collectionId;

  const listQuery = useQuery({
    ...queries.collections.list.queryOptions({ input: {} }),
    refetchOnWindowFocus: "always",
  });
  const collections = listQuery.data ?? [];
  const activeCollection = useMemo(
    () => collections.find((c) => c.id === collectionId) ?? null,
    [collections, collectionId],
  );
  const canDeleteCollection =
    activeCollection !== null && activeCollection.kind !== CALENDAR_COLLECTION_KIND;

  const recordsQueryOptions = queries.collections.records.list.queryOptions({
    input: activeCollection
      ? { collectionId: activeCollection.id, query: search.trim() || undefined }
      : skipToken,
  });
  const recordsQuery = useQuery({
    ...recordsQueryOptions,
    refetchOnWindowFocus: "always",
  });

  const moveRecord = useSave({
    save: async (
      input: { collectionId: string; recordId: string; fieldId: string; value: string | null },
      client,
    ) => {
      const queryKey = recordsQueryOptions.queryKey;
      const before = queryClient
        .getQueryData(queryKey)
        ?.find((record) => record.id === input.recordId);
      const saved = await client.collections.records.save({
        collectionId: input.collectionId,
        recordId: input.recordId,
        values: { [input.fieldId]: input.value },
      });
      if (!before) return;
      queryClient.setQueryData(queryKey, (current) => {
        if (!current?.includes(before)) return undefined;
        return current.map((record) => (record === before ? saved : record));
      });
    },
    stale: [queries.collections.records.list.key()],
    onFailed: (error) => toast.error(errorText(error)),
  });

  const records = recordsQuery.data ?? [];
  const pendingMove =
    moveRecord.pending && moveRecord.input?.collectionId === activeCollection?.id
      ? moveRecord.input
      : undefined;
  const shownRecords = pendingMove
    ? records.map((record) =>
        record.id === pendingMove.recordId
          ? { ...record, values: { ...record.values, [pendingMove.fieldId]: pendingMove.value } }
          : record,
      )
    : records;
  const selectedRecord = useMemo(
    () => shownRecords.find((r) => r.id === selectedRecordId) ?? null,
    [shownRecords, selectedRecordId],
  );

  useEffect(() => {
    if (activeCollection?.views[0]) {
      setViewType(activeCollection.views[0].type);
    }
    setSelectedRecordId(recordParam);
    setConfirmDeleteCollection(false);
    setSearch("");
  }, [activeCollection?.id]);

  useEffect(() => {
    if (recordParam) setSelectedRecordId(recordParam);
  }, [recordParam]);

  function clearSelectedRecord() {
    setSelectedRecordId(null);
    if (searchParams.has("record")) {
      const next = new URLSearchParams(searchParams);
      next.delete("record");
      setSearchParams(next, { replace: true });
    }
  }

  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "collections" || frame.type === "pins") {
            void spaceChanged(frame.type, queryClient);
          }
        },
      ),
    [queryClient, queries],
  );

  const togglePin = useSave({
    save: async (col: Collection, client) => {
      if (col.pinned) {
        await client.pins.unpin({ collectionId: col.id });
      } else {
        await client.pins.pin({ collectionId: col.id });
      }
    },
    failed: t`Could not update pin`,
    onSaved: () => {
      void spaceChanged("pins", queryClient);
      void listQuery.refetch();
    },
  });

  const deleteCollection = useSave({
    save: async (id: string, client) => {
      await client.collections.archive({ collectionId: id, archived: true });
    },
    failed: t`Could not delete list`,
    onSaved: (_saved, deletedId) => {
      setConfirmDeleteCollection(false);
      toast.success(t`Deleted`);
      void spaceChanged("collections", queryClient);
      void spaceChanged("pins", queryClient);
      void listQuery.refetch();
      if (currentCollectionIdRef.current === deletedId) {
        navigate("/app/collections", { replace: true });
      }
    },
  });

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="app-drag flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        {desktopBridge() ? <WindowChrome className={rail ? "md:hidden" : undefined} /> : null}
        <div className="flex min-w-fit flex-1 items-center gap-1">
          {activeCollection ? (
            <IconTooltip label={t`Back to CRM`}>
              <Link
                to="/app/collections"
                aria-label={t`Back to CRM`}
                className={buttonVariants({
                  variant: "ghost",
                  size: "icon",
                  className: "app-no-drag text-muted-foreground",
                })}
              >
                <ChevronLeft />
              </Link>
            </IconTooltip>
          ) : (
            <IconTooltip label={t`Back`}>
              <Link
                to="/app"
                aria-label={t`Back`}
                className={buttonVariants({
                  variant: "ghost",
                  size: "icon",
                  className: `app-no-drag text-muted-foreground ${rail ? "md:hidden" : ""}`,
                })}
              >
                <ChevronLeft />
              </Link>
            </IconTooltip>
          )}
          <SectionHeading as="h2" variant="title" className="truncate">
            {activeCollection ? activeCollection.name : <Trans>CRM</Trans>}
          </SectionHeading>
        </div>

        <div className="app-no-drag flex items-center gap-2">
          {activeCollection ? (
            <>
              <ToggleGroup
                variant="segmented"
                size="sm"
                spacing={1}
                value={[viewType]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (
                    next === "table" ||
                    next === "board" ||
                    next === "calendar" ||
                    next === "list"
                  ) {
                    setViewType(next);
                  }
                }}
              >
                <ToggleGroupItem value="table" aria-label={t`Table`}>
                  <Table2 aria-hidden="true" />
                </ToggleGroupItem>
                <ToggleGroupItem value="board" aria-label={t`Board`}>
                  <SquareKanban aria-hidden="true" />
                </ToggleGroupItem>
                <ToggleGroupItem value="calendar" aria-label={t`Calendar`}>
                  <CalendarIcon aria-hidden="true" />
                </ToggleGroupItem>
                <ToggleGroupItem value="list" aria-label={t`List`}>
                  <List aria-hidden="true" />
                </ToggleGroupItem>
              </ToggleGroup>

              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t`List options`}
                      disabled={togglePin.pending || deleteCollection.pending}
                    />
                  }
                >
                  <MoreHorizontal aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={togglePin.pending}
                    onClick={() => togglePin.run(activeCollection)}
                  >
                    {activeCollection.pinned ? (
                      <>
                        <PinOff aria-hidden="true" />
                        <Trans>Unpin from sidebar</Trans>
                      </>
                    ) : (
                      <>
                        <Pin aria-hidden="true" />
                        <Trans>Pin to sidebar</Trans>
                      </>
                    )}
                  </DropdownMenuItem>
                  {canDeleteCollection ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={deleteCollection.pending}
                        onClick={() => setConfirmDeleteCollection(true)}
                      >
                        <Trash2 aria-hidden="true" />
                        <Trans>Delete list</Trans>
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>

              <Button size="sm" onClick={() => setCreatingRecord(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" />
                <Trans>New record</Trans>
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={() => setCreatingCollection(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" />
              <Trans>New list</Trans>
            </Button>
          )}
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        {listQuery.error ? (
          <Notice tone="error">{errorText(listQuery.error)}</Notice>
        ) : listQuery.isPending ? (
          <div className="flex justify-center py-12">
            <Spinner />
          </div>
        ) : !activeCollection ? (
          collections.length === 0 ? (
            <Empty className="py-16">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Table2 aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                  <Trans>No CRM lists yet</Trans>
                </EmptyTitle>
                <EmptyDescription>
                  <Trans>
                    Create a list for contacts, deals, projects, or anything your bots track.
                  </Trans>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="mx-auto grid max-w-4xl grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {collections.map((collection) => (
                <Link
                  key={collection.id}
                  to={`/app/collections/${encodeURIComponent(collection.id)}`}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 transition-colors hover:bg-accent/50"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="truncate text-body font-medium text-foreground">
                      {collection.name}
                    </span>
                    {collection.pinned ? (
                      <Pin
                        size={14}
                        strokeWidth={1.75}
                        aria-hidden="true"
                        className="shrink-0 text-muted-foreground"
                      />
                    ) : null}
                  </div>
                  <div className="flex items-center justify-between text-body-sm text-muted-foreground">
                    <span>
                      <Trans>{collection.recordCount ?? 0} records</Trans>
                    </span>
                    <span>
                      <Trans>{collection.fields.length} fields</Trans>
                    </span>
                  </div>
                </Link>
              ))}
            </div>
          )
        ) : (
          <div className="flex flex-col gap-4">
            <div className="max-w-xs">
              <ListSearchInput
                query={search}
                setQuery={setSearch}
                placeholder={t`Search records`}
                label={t`Search records`}
              />
            </div>

            {recordsQuery.error ? (
              <Notice tone="error">{errorText(recordsQuery.error)}</Notice>
            ) : recordsQuery.isPending ? (
              <div className="flex justify-center py-12">
                <Spinner />
              </div>
            ) : viewType === "table" ? (
              <CollectionTableView
                fields={activeCollection.fields}
                records={records}
                onSelectRecord={(record) => setSelectedRecordId(record.id)}
              />
            ) : viewType === "board" ? (
              <CollectionBoardView
                fields={activeCollection.fields}
                records={shownRecords}
                groupByFieldId={
                  activeCollection.views.find((v) => v.type === "board")?.groupByFieldId
                }
                changing={moveRecord.pending}
                onSelectRecord={(record) => setSelectedRecordId(record.id)}
                onMoveRecord={(recordId, fieldId, value) =>
                  moveRecord.run({
                    collectionId: activeCollection.id,
                    recordId,
                    fieldId,
                    value,
                  })
                }
              />
            ) : viewType === "calendar" ? (
              <CollectionCalendarView
                fields={activeCollection.fields}
                records={records}
                onSelectRecord={(record) => setSelectedRecordId(record.id)}
              />
            ) : (
              <CollectionListView
                fields={activeCollection.fields}
                records={records}
                onSelectRecord={(record) => setSelectedRecordId(record.id)}
              />
            )}
          </div>
        )}
      </main>

      <CreateCollectionDialog
        open={creatingCollection}
        onOpenChange={setCreatingCollection}
        onCreated={(created) => {
          void listQuery.refetch();
          navigate(`/app/collections/${encodeURIComponent(created.id)}`);
        }}
      />

      {activeCollection ? (
        <CreateRecordDialog
          collection={activeCollection}
          open={creatingRecord}
          onOpenChange={setCreatingRecord}
          onSaved={() => {
            void recordsQuery.refetch();
            void listQuery.refetch();
          }}
        />
      ) : null}

      {activeCollection && canDeleteCollection ? (
        <ConfirmDialog
          open={confirmDeleteCollection}
          onCancel={() => setConfirmDeleteCollection(false)}
          title={<Trans>Delete list?</Trans>}
          description={<Trans>This removes the list and its records from CRM.</Trans>}
          confirmLabel={<Trans>Delete</Trans>}
          busy={deleteCollection.pending}
          onConfirm={() => deleteCollection.run(activeCollection.id)}
        />
      ) : null}

      {activeCollection && selectedRecord ? (
        <RecordDetailSheet
          collection={activeCollection}
          record={selectedRecord}
          onClose={clearSelectedRecord}
          onChanged={() => {
            void recordsQuery.refetch();
            void listQuery.refetch();
          }}
          onNavigateRecord={(targetCollectionId, targetRecordId) => {
            navigate(
              `/app/collections/${encodeURIComponent(targetCollectionId)}?record=${encodeURIComponent(targetRecordId)}`,
            );
            if (targetCollectionId === activeCollection.id) {
              setSelectedRecordId(targetRecordId);
            }
          }}
        />
      ) : null}
    </div>
  );
}

function CreateCollectionDialog({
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
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CreateRecordDialog({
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
      setValues({});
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
        </form>
      </DialogContent>
    </Dialog>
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
          placeholder={t`Select`}
          options={field.options.map((opt) => ({ value: opt.id, label: opt.label }))}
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
        <Input
          id={id}
          type="text"
          value={selected.join(", ")}
          onChange={(e) =>
            onChange(
              e.target.value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            )
          }
          required={field.required}
        />
      </Field>
    );
  }
  return (
    <Field>
      <FieldLabel htmlFor={id}>{field.name}</FieldLabel>
      <Input
        id={id}
        type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(e) =>
          onChange(
            field.type === "number"
              ? e.target.value
                ? Number(e.target.value)
                : null
              : e.target.value,
          )
        }
        required={field.required}
      />
    </Field>
  );
}

function RecordDetailSheet({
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
  const { t } = useLingui();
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

  const title = collectionRecordTitle(collection.fields, record);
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
                  const formatted = formatFieldValue(field, record.values[field.id]);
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
                    <dd className="text-body tabular-nums text-foreground">
                      {new Date(record.startsAt).toLocaleString()}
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
