import { Trans, useLingui } from "@lingui/react/macro";
import type { Collection, CollectionViewType } from "@rakazo/contracts";
import { CALENDAR_COLLECTION_KIND } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import {
  Button,
  buttonVariants,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  ListSearchInput,
  SectionHeading,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Calendar as CalendarIcon,
  ChevronDown,
  ChevronLeft,
  Columns3,
  List,
  MoreHorizontal,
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
import { AskBotButton } from "../../components/spaces/AskBotButton";
import { CollectionBoardView } from "../../components/views/board-view";
import { CollectionCalendarView } from "../../components/views/calendar-view";
import { CollectionListView } from "../../components/views/list-view";
import { CollectionTableView } from "../../components/views/table-view";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId, useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import {
  CreateCollectionDialog,
  CreateRecordDialog,
  RecordDetailSheet,
} from "./collection-dialogs";
import { EditFieldsDialog } from "./collection-fields-dialog";

const LAST_COLLECTION_STORAGE_PREFIX = "rakazo:collections:last:";

function lastCollectionStorageKey(userId: string | null, spaceId: string): string {
  return `${LAST_COLLECTION_STORAGE_PREFIX}${userId ?? ""}:${spaceId}`;
}

function readLastCollectionId(userId: string | null, spaceId: string): string | null {
  try {
    return window.localStorage.getItem(lastCollectionStorageKey(userId, spaceId));
  } catch {
    return null;
  }
}

function writeLastCollectionId(userId: string | null, spaceId: string, collectionId: string) {
  try {
    window.localStorage.setItem(lastCollectionStorageKey(userId, spaceId), collectionId);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function CollectionsPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const navigate = useNavigate();
  const { collectionId } = useParams<{ collectionId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const recordParam = searchParams.get("record");
  const userId = useQueryUserId();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [creatingRecord, setCreatingRecord] = useState(false);
  const [confirmDeleteCollection, setConfirmDeleteCollection] = useState(false);
  // The list whose fields are being edited, so a refresh that changes the shown list closes the
  // editor instead of leaving it editing another list.
  const [editingFieldsOf, setEditingFieldsOf] = useState<string | null>(null);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(recordParam);
  const [viewType, setViewType] = useState<CollectionViewType>("table");
  const [search, setSearch] = useState("");
  const currentCollectionIdRef = useRef(collectionId);
  currentCollectionIdRef.current = collectionId;

  const listQuery = useQuery({
    ...queries.collections.list.queryOptions({ input: {} }),
    refetchOnWindowFocus: "always",
  });
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const bots = botsQuery.data ?? [];
  const collections = listQuery.data ?? [];
  const firstCollection = collections[0] ?? null;
  const lastCollectionId = firstCollection
    ? readLastCollectionId(userId, firstCollection.spaceId)
    : null;
  const defaultCollection =
    (lastCollectionId ? collections.find((c) => c.id === lastCollectionId) : null) ??
    firstCollection;
  const matchedCollection = collectionId
    ? (collections.find((c) => c.id === collectionId) ?? null)
    : null;
  const activeCollection = matchedCollection ?? defaultCollection;
  const recordParamApplies = !collectionId || activeCollection?.id === collectionId;
  const canDeleteCollection =
    activeCollection !== null && activeCollection.kind !== CALENDAR_COLLECTION_KIND;

  useEffect(() => {
    if (!activeCollection) return;
    if (collectionId && activeCollection.id !== collectionId) return;
    writeLastCollectionId(userId, activeCollection.spaceId, activeCollection.id);
  }, [activeCollection, collectionId, userId]);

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
  const hasSearch = Boolean(search.trim());
  const showingEmptyRecords =
    Boolean(activeCollection) &&
    !recordsQuery.error &&
    !recordsQuery.isPending &&
    records.length === 0 &&
    !hasSearch &&
    (viewType === "table" || viewType === "list");
  const emptyRecordAction = hasSearch ? (
    <Button variant="secondary" onClick={() => setSearch("")}>
      <Trans>Clear search</Trans>
    </Button>
  ) : activeCollection ? (
    <>
      <Button onClick={() => setCreatingRecord(true)}>
        <Plus data-icon="inline-start" aria-hidden="true" />
        <Trans>New record</Trans>
      </Button>
      <AskBotButton
        bots={bots.filter((bot) =>
          activeCollection.memberUserId
            ? bot.conversationMode === "private"
            : bot.conversationMode !== "private",
        )}
        prompt={t`Add records to the "${activeCollection.name}" CRM list: `}
      />
    </>
  ) : null;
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
    setSelectedRecordId(recordParamApplies ? recordParam : null);
    setCreatingRecord(false);
    setConfirmDeleteCollection(false);
    setSearch("");
  }, [activeCollection?.id]);

  useEffect(() => {
    if (recordParam && recordParamApplies) setSelectedRecordId(recordParam);
  }, [recordParam, recordParamApplies]);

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
        {desktopBridge() ? <WindowChrome besideRail={rail} /> : null}
        <div className="flex min-w-36 max-w-full flex-1 items-center gap-1">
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
          {activeCollection ? (
            <SectionHeading as="h2" variant="title" className="min-w-0">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="app-no-drag -ms-2 max-w-full min-w-0 shrink gap-1 px-2 text-body-lg font-medium text-foreground"
                      aria-label={t`CRM list: ${activeCollection.name}`}
                    />
                  }
                >
                  <span className="truncate">{activeCollection.name}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-auto min-w-48">
                  <DropdownMenuRadioGroup
                    value={activeCollection.id}
                    onValueChange={(nextId) => {
                      if (nextId && nextId !== activeCollection.id) {
                        navigate(`/app/collections/${encodeURIComponent(nextId)}`);
                      }
                    }}
                  >
                    {collections.map((collection) => (
                      <DropdownMenuRadioItem key={collection.id} value={collection.id}>
                        <span className="truncate">{collection.name}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setCreatingCollection(true)}>
                    <Plus aria-hidden="true" />
                    <Trans>New list</Trans>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SectionHeading>
          ) : (
            <SectionHeading as="h2" variant="title" className="truncate">
              <Trans>CRM</Trans>
            </SectionHeading>
          )}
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
                      <DropdownMenuItem onClick={() => setEditingFieldsOf(activeCollection.id)}>
                        <Columns3 aria-hidden="true" />
                        <Trans>Edit fields</Trans>
                      </DropdownMenuItem>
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

              {!showingEmptyRecords ? (
                <Button size="sm" onClick={() => setCreatingRecord(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" />
                  <Trans>New record</Trans>
                </Button>
              ) : null}
            </>
          ) : null}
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
          <Empty className="py-16">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Table2 aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>
                <Trans>No CRM lists yet</Trans>
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button onClick={() => setCreatingCollection(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" />
                <Trans>New list</Trans>
              </Button>
              <AskBotButton bots={bots} prompt={t`Create a CRM list for `} />
            </EmptyContent>
          </Empty>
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
                filtered={hasSearch}
                emptyAction={emptyRecordAction}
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
                filtered={hasSearch}
                emptyAction={emptyRecordAction}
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
        <EditFieldsDialog
          collection={activeCollection}
          open={editingFieldsOf === activeCollection.id}
          onOpenChange={(open) => setEditingFieldsOf(open ? activeCollection.id : null)}
          onSaved={() => {
            void spaceChanged("collections", queryClient);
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
