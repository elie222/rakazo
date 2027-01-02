import { Trans, useLingui } from "@lingui/react/macro";
import type { Collection, CollectionRecordCursor, CollectionViewType } from "@rakazo/contracts";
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
  WorkspaceAppIllustration,
} from "@rakazo/ui-web";
import { skipToken, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Calendar as CalendarIcon,
  ChevronDown,
  ChevronLeft,
  List,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  SquareKanban,
  Table2,
  Trash2,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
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
import { LoadMoreButton } from "./artifact-list";
import {
  CreateCollectionDialog,
  CreateRecordDialog,
  RecordDetailSheet,
} from "./collection-dialogs";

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

  const recordsSearch = useDeferredValue(search.trim());
  const recordsQueryOptions = queries.collections.records.page.infiniteOptions({
    input: activeCollection
      ? (cursor: CollectionRecordCursor | null) => ({
          collectionId: activeCollection.id,
          query: recordsSearch || undefined,
          ...(cursor ? { cursor } : {}),
        })
      : skipToken,
    initialPageParam: null as CollectionRecordCursor | null,
    getNextPageParam: (page) => page.nextCursor,
    refetchOnWindowFocus: "always",
    // A search keeps showing this collection's last results until its own arrive.
    placeholderData: (previous, previousQuery) =>
      (previousQuery?.queryKey[1] as { input?: { collectionId?: string } } | undefined)?.input
        ?.collectionId === activeCollection?.id
        ? previous
        : undefined,
  });
  const recordsQuery = useInfiniteQuery(recordsQueryOptions);
  const records = useMemo(
    () => recordsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [recordsQuery.data],
  );
  const { hasNextPage, fetchNextPage } = recordsQuery;
  // The board and calendar place records by value, so they need every page.
  const showsAllPages = viewType === "board" || viewType === "calendar";
  const loadsNextPage =
    hasNextPage &&
    (showsAllPages || records.length === 0) &&
    !recordsQuery.isFetching &&
    !recordsQuery.isError;
  useEffect(() => {
    if (loadsNextPage) void fetchNextPage({ cancelRefetch: false });
  }, [loadsNextPage, fetchNextPage, recordsQuery.data]);

  // The open record read by id, as it may be past the loaded pages. Nothing is kept once it closes,
  // so a record deleted since cannot show again.
  const selectedRecordQuery = useQuery({
    ...queries.collections.records.list.queryOptions({
      input:
        activeCollection && selectedRecordId
          ? { collectionId: activeCollection.id, recordId: selectedRecordId }
          : skipToken,
    }),
    refetchOnWindowFocus: "always",
    gcTime: 0,
  });

  const moveRecord = useSave({
    save: async (
      input: { collectionId: string; recordId: string; fieldId: string; value: string | null },
      client,
    ) => {
      const queryKey = recordsQueryOptions.queryKey;
      const before = queryClient
        .getQueryData(queryKey)
        ?.pages.flatMap((page) => page.items)
        .find((record) => record.id === input.recordId);
      const saved = await client.collections.records.save({
        collectionId: input.collectionId,
        recordId: input.recordId,
        values: { [input.fieldId]: input.value },
      });
      if (!before) return;
      queryClient.setQueryData(queryKey, (current) => {
        if (!current?.pages.some((page) => page.items.includes(before))) return undefined;
        return {
          ...current,
          pages: current.pages.map((page) => ({
            ...page,
            items: page.items.map((record) => (record === before ? saved : record)),
          })),
        };
      });
    },
    stale: [queries.collections.records.page.key(), queries.collections.records.list.key()],
    onFailed: (error) => toast.error(errorText(error)),
  });

  const hasSearch = Boolean(search.trim());
  const showingEmptyRecords =
    Boolean(activeCollection) &&
    Boolean(recordsQuery.data) &&
    !hasNextPage &&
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
        prompt={t`Add records to the "${activeCollection.name}" list: `}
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
  // Kept while its edits are unsaved, even when a search result that arrives leaves it out.
  const [openedRecord, setOpenedRecord] = useState<(typeof records)[number] | null>(null);
  const selectedRecord = useMemo(
    () =>
      shownRecords.find((r) => r.id === selectedRecordId) ??
      selectedRecordQuery.data?.[0] ??
      (hasSearch && openedRecord?.id === selectedRecordId ? openedRecord : null),
    [shownRecords, selectedRecordId, selectedRecordQuery.data, hasSearch, openedRecord],
  );
  const pageStatus = !recordsQuery.data ? null : recordsQuery.isError ? (
    <Notice tone="error">
      <Trans>Could not load records.</Trans>
      <Button
        variant="secondary"
        size="xs"
        className="ms-2"
        disabled={recordsQuery.isFetching}
        onClick={() =>
          void (recordsQuery.isFetchNextPageError ? fetchNextPage() : recordsQuery.refetch())
        }
      >
        <Trans>Try again</Trans>
      </Button>
    </Notice>
  ) : !hasNextPage ? null : showsAllPages || records.length === 0 ? (
    <div className="flex justify-center">
      <Spinner aria-label={t`Loading…`} />
    </div>
  ) : (
    <LoadMoreButton
      loading={recordsQuery.isFetching}
      onClick={() => void fetchNextPage({ cancelRefetch: false })}
    />
  );

  function openRecord(record: (typeof records)[number]) {
    setOpenedRecord(record);
    setSelectedRecordId(record.id);
  }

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
    setSelectedRecordId(recordParamApplies ? recordParam : null);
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
                      aria-label={t`List: ${activeCollection.name}`}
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
              <Trans>Lists</Trans>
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
              <EmptyMedia>
                <WorkspaceAppIllustration app="collections" />
              </EmptyMedia>
              <EmptyTitle>
                <Trans>No lists yet</Trans>
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button onClick={() => setCreatingCollection(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" />
                <Trans>New list</Trans>
              </Button>
              <AskBotButton bots={bots} prompt={t`Create a list for `} />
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

            {showsAllPages ? pageStatus : null}
            {recordsQuery.error && !recordsQuery.data ? (
              <Notice tone="error">{errorText(recordsQuery.error)}</Notice>
            ) : recordsQuery.isPending ? (
              <div className="flex justify-center py-12">
                <Spinner />
              </div>
            ) : hasNextPage && records.length === 0 ? null : viewType === "table" ? (
              <CollectionTableView
                fields={activeCollection.fields}
                records={records}
                onSelectRecord={openRecord}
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
                onSelectRecord={openRecord}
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
                onSelectRecord={openRecord}
              />
            ) : (
              <CollectionListView
                fields={activeCollection.fields}
                records={records}
                onSelectRecord={openRecord}
                filtered={hasSearch}
                emptyAction={emptyRecordAction}
              />
            )}
            {showsAllPages ? null : pageStatus}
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
          description={<Trans>This removes the list and its records.</Trans>}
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
            setOpenedRecord(null);
            void recordsQuery.refetch();
            void selectedRecordQuery.refetch();
            void listQuery.refetch();
          }}
          onNavigateRecord={(targetCollectionId, targetRecordId) => {
            navigate(
              `/app/collections/${encodeURIComponent(targetCollectionId)}?record=${encodeURIComponent(targetRecordId)}`,
            );
            if (targetCollectionId === activeCollection.id) {
              if (!records.some((item) => item.id === targetRecordId)) setSearch("");
              setSelectedRecordId(targetRecordId);
            }
          }}
        />
      ) : null}
    </div>
  );
}
