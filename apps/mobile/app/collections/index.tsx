import { useLingui } from "@lingui/react/macro";
import type {
  Collection,
  CollectionRecord,
  CollectionRecordCursor,
  CollectionRecordPage,
} from "@rakazo/contracts";
import { CALENDAR_COLLECTION_KIND } from "@rakazo/contracts";
import { collectionRecordTitle, formatFieldValue } from "@rakazo/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { AskBotButton } from "../../components/bots/ask-bot-button";
import {
  HeaderAddButtonFallback,
  HeaderMoreMenuFallback,
} from "../../components/native/header-filter-menu";
import { NativeActionButton } from "../../components/native/native-action-button";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { Chevron } from "../../components/ui/row-accessories";
import { WorkspaceAppIllustration } from "../../components/ui/workspace-app-illustration";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { CreateListSheet, RecordSheet } from "../../lib/collections/crm-sheets";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import {
  assertSpaceScope,
  queryClient,
  refreshRpcQueries,
  rpcQuery,
  useSave,
} from "../../lib/query/query";
import { useScreenQuery, useScreenRefetch } from "../../lib/query/screen-query";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

const lastCollectionIdBySpace = new Map<string, string>();

export default function CollectionsScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const { collectionId } = useLocalSearchParams<{ collectionId?: string }>();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshing, setRefreshing] = useState(false);
  const [creatingList, setCreatingList] = useState(false);
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(
    collectionId ?? null,
  );
  const [editingRecord, setEditingRecord] = useState<CollectionRecord | "new" | null>(null);

  useEffect(() => {
    if (collectionId) setSelectedCollectionId(collectionId);
  }, [collectionId]);

  const listRead = rpcQuery("collections/list", {});
  const listQuery = useScreenQuery(listRead);
  const collections = listQuery.data ?? [];
  const firstCollection = collections[0] ?? null;
  const lastCollectionId = firstCollection
    ? (lastCollectionIdBySpace.get(firstCollection.spaceId) ?? null)
    : null;
  const defaultCollection =
    (lastCollectionId ? collections.find((c) => c.id === lastCollectionId) : null) ??
    firstCollection;
  const activeCollection =
    (selectedCollectionId ? collections.find((c) => c.id === selectedCollectionId) : null) ??
    defaultCollection;

  useEffect(() => {
    if (!activeCollection) return;
    if (selectedCollectionId && activeCollection.id !== selectedCollectionId) return;
    lastCollectionIdBySpace.set(activeCollection.spaceId, activeCollection.id);
  }, [activeCollection, selectedCollectionId]);

  useEffect(() => {
    setEditingRecord(null);
  }, [activeCollection?.id]);

  const recordsInput = { collectionId: activeCollection?.id ?? "" };
  const recordsKey = rpcQuery("collections/records/page", recordsInput).queryKey;
  const recordsQuery = useInfiniteQuery(
    {
      queryKey: recordsKey,
      queryFn: (context) => {
        // `rpcQuery` below takes the scope selected now, which must still be the one in this key.
        assertSpaceScope(context.queryKey);
        return rpcQuery("collections/records/page", {
          ...recordsInput,
          ...(context.pageParam ? { cursor: context.pageParam } : {}),
        }).queryFn(context as never) as Promise<CollectionRecordPage>;
      },
      initialPageParam: null as CollectionRecordCursor | null,
      getNextPageParam: (page: CollectionRecordPage) => page.nextCursor,
      enabled: Boolean(activeCollection),
    },
    queryClient,
  );
  useScreenRefetch(recordsKey, recordsQuery.refetch, { enabled: Boolean(activeCollection) });

  const focused = useIsFocused();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const selectedCollectionIdRef = useRef(selectedCollectionId);
  selectedCollectionIdRef.current = selectedCollectionId;
  const canDeleteCollection =
    activeCollection !== null && activeCollection.kind !== CALENDAR_COLLECTION_KIND;
  useSpaceChanges(
    "collections",
    () => {
      void refreshRpcQueries("collections/list");
      void refreshRpcQueries("collections/records/page");
    },
    focused,
  );

  const togglePin = useSave({
    save: async (col: Collection, send) => {
      if (col.pinned) {
        await send("pins/unpin", { collectionId: col.id });
      } else {
        await send("pins/pin", { collectionId: col.id });
      }
    },
    stale: [listRead.queryKey, rpcQuery("pins/list", {}).queryKey.slice(0, -1)],
    onFailed: (cause) => Alert.alert(t`Lists`, errorText(cause, t`Try again.`)),
  });

  const deleteCollection = useSave({
    save: async (id: string, send) => {
      await send("collections/archive", { collectionId: id, archived: true });
    },
    stale: [listRead.queryKey, rpcQuery("pins/list", {}).queryKey.slice(0, -1)],
    onSaved: (_saved, deletedId) => {
      if (!focusedRef.current || selectedCollectionIdRef.current !== deletedId) return;
      setSelectedCollectionId(null);
    },
    onFailed: (cause) => Alert.alert(t`Could not delete list`, errorText(cause, t`Try again.`)),
  });

  function confirmDeleteCollection(col: Collection) {
    if (deleteCollection.pending) return;
    Alert.alert(t`Delete list?`, t`This removes the list and its records.`, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Delete`,
        style: "destructive",
        onPress: () => deleteCollection.run(col.id),
      },
    ]);
  }

  useScreenHeader({
    title: activeCollection?.name ?? t`Lists`,
    actions: !listQuery.data
      ? null
      : activeCollection
        ? [
            {
              kind: "menu",
              label: t`List options`,
              symbol: "ellipsis.circle",
              items: [
                ...(collections.length > 1
                  ? collections.map((col) => ({
                      id: `list:${col.id}`,
                      label: col.name,
                      selected: col.id === activeCollection.id,
                    }))
                  : []),
                {
                  id: "new-list",
                  label: t`New list`,
                },
                {
                  id: "pin",
                  label: activeCollection.pinned ? t`Unpin from sidebar` : t`Pin to sidebar`,
                },
                ...(canDeleteCollection
                  ? [
                      {
                        id: "delete",
                        label: t`Delete list`,
                        destructive: true,
                      },
                    ]
                  : []),
              ],
              onSelect: (id) => {
                if (id.startsWith("list:")) {
                  setSelectedCollectionId(id.slice("list:".length));
                } else if (id === "new-list") {
                  setCreatingList(true);
                } else if (id === "pin" && !togglePin.pending) {
                  togglePin.run(activeCollection);
                } else if (id === "delete" && canDeleteCollection) {
                  confirmDeleteCollection(activeCollection);
                }
              },
              Fallback: HeaderMoreMenuFallback,
            },
            {
              kind: "icon",
              label: t`New record`,
              symbol: "plus",
              onPress: () => setEditingRecord("new"),
              Fallback: HeaderAddButtonFallback,
            },
          ]
        : [
            {
              kind: "icon",
              label: t`New list`,
              symbol: "plus",
              onPress: () => setCreatingList(true),
              Fallback: HeaderAddButtonFallback,
            },
          ],
  });

  if (listQuery.isPending && !listQuery.data) {
    return (
      <View style={styles.center}>
        <LoadingIndicator />
      </View>
    );
  }

  if (listQuery.error && !listQuery.data) {
    return (
      <View style={[styles.screen, sideInsets]}>
        <LoadFailure
          message={errorText(listQuery.error, t`Could not load lists.`)}
          onRetry={() => void listQuery.refetch()}
        />
      </View>
    );
  }

  const createListSheet = (
    <CreateListSheet
      visible={creatingList}
      onClose={() => setCreatingList(false)}
      onCreated={(created) => {
        setSelectedCollectionId(created.id);
        void listQuery.refetch();
      }}
    />
  );

  if (!activeCollection) {
    return (
      <>
        <ScrollView
          style={[styles.screen, sideInsets]}
          contentContainerStyle={styles.content}
          contentInsetAdjustmentBehavior="automatic"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                void listQuery.refetch().finally(() => setRefreshing(false));
              }}
            />
          }
        >
          <EmptyState
            media={<WorkspaceAppIllustration app="collections" />}
            title={t`No lists yet`}
            action={{
              label: t`New list`,
              prominence: "primary",
              onPress: () => setCreatingList(true),
            }}
          >
            <AskBotButton prompt={t`Create a list for `} />
          </EmptyState>
        </ScrollView>
        {createListSheet}
      </>
    );
  }

  if (recordsQuery.error && !recordsQuery.data) {
    return (
      <>
        <View style={[styles.screen, sideInsets]}>
          <LoadFailure
            message={errorText(recordsQuery.error, t`Could not load records.`)}
            onRetry={() => void recordsQuery.refetch()}
          />
        </View>
        {createListSheet}
      </>
    );
  }

  const records = recordsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const summaryField = activeCollection.fields.find((f) => !f.primary && f.type !== "relation");
  const untitled = t`Untitled`;
  const yes = t`Yes`;
  const no = t`No`;

  return (
    <>
      <FlatList
        style={[styles.screen, sideInsets]}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        data={records}
        keyExtractor={(item) => item.id}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void Promise.all([listQuery.refetch(), recordsQuery.refetch()]).finally(() =>
                setRefreshing(false),
              );
            }}
          />
        }
        ListEmptyComponent={
          recordsQuery.isPending ? (
            <View style={styles.empty}>
              <LoadingIndicator />
            </View>
          ) : (
            <EmptyState
              title={t`No records yet`}
              action={{
                label: t`New record`,
                prominence: "primary",
                onPress: () => setEditingRecord("new"),
              }}
            >
              <AskBotButton
                conversationMode={activeCollection.memberUserId ? "private" : "shared"}
                prompt={t`Add records to the "${activeCollection.name}" list: `}
              />
            </EmptyState>
          )
        }
        ListFooterComponent={
          recordsQuery.isError ? (
            <LoadFailure
              message={t`Could not load records.`}
              onRetry={() =>
                void (recordsQuery.isFetchNextPageError
                  ? recordsQuery.fetchNextPage()
                  : recordsQuery.refetch())
              }
            />
          ) : recordsQuery.hasNextPage ? (
            <NativeActionButton
              label={t`Load more`}
              variant="text"
              prominence="secondary"
              busy={recordsQuery.isFetchingNextPage}
              disabled={recordsQuery.isFetching}
              onPress={() => void recordsQuery.fetchNextPage({ cancelRefetch: false })}
            />
          ) : undefined
        }
        renderItem={({ item }) => {
          const title = collectionRecordTitle(activeCollection.fields, item, untitled);
          const secondary = summaryField
            ? formatFieldValue(summaryField, item.values[summaryField.id], yes, no)
            : "";
          return (
            <Pressable
              accessibilityRole="button"
              onPress={() => setEditingRecord(item)}
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            >
              <View style={styles.rowBody}>
                <Text numberOfLines={1} style={styles.rowTitle}>
                  {title}
                </Text>
                {secondary ? (
                  <Text numberOfLines={1} style={styles.rowMeta}>
                    {secondary}
                  </Text>
                ) : null}
              </View>
              <Chevron />
            </Pressable>
          );
        }}
      />
      {createListSheet}
      <RecordSheet
        collection={activeCollection}
        record={editingRecord === "new" ? null : editingRecord}
        visible={editingRecord !== null}
        onClose={() => setEditingRecord(null)}
        onChanged={() => {
          void recordsQuery.refetch();
          void listQuery.refetch();
        }}
      />
    </>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: native.page,
    },
    content: {
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 32,
      gap: 6,
    },
    center: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: native.page,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: 12,
      backgroundColor: native.groupedCell,
    },
    rowPressed: {
      backgroundColor: native.fillPressed,
    },
    rowBody: {
      flex: 1,
      gap: 2,
    },
    rowTitle: {
      fontSize: 16,
      fontWeight: "500",
      color: native.label,
    },
    rowMeta: {
      fontSize: 13,
      color: native.secondaryLabel,
    },
    empty: {
      paddingVertical: 64,
      paddingHorizontal: 24,
      alignItems: "center",
      gap: 6,
    },
    emptyTitle: {
      fontSize: 17,
      fontWeight: "600",
      color: native.label,
    },
    emptyBody: {
      fontSize: 14,
      color: native.secondaryLabel,
      textAlign: "center",
    },
    emptyAction: {
      marginTop: 8,
    },
  });
}
