import { useLingui } from "@lingui/react/macro";
import type { Collection, CollectionField, CollectionRecord } from "@rakazo/contracts";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  HeaderAddButtonFallback,
  HeaderArchiveButtonFallback,
  HeaderPinButtonFallback,
} from "../../components/native/header-filter-menu";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSymbol } from "../../components/native/native-symbol";
import { LoadFailure } from "../../components/ui/load-failure";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { CreateListSheet, RecordSheet } from "../../lib/collections/crm-sheets";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

function recordTitle(
  fields: readonly CollectionField[],
  record: CollectionRecord,
  untitled: string,
): string {
  const primary = fields.find((f) => f.primary);
  const candidates = [
    primary ? record.values[primary.id] : undefined,
    record.values.title,
    record.values.name,
    ...fields.filter((f) => f.type === "text").map((f) => record.values[f.id]),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return untitled;
}

function formatValue(field: CollectionField, value: unknown, yes: string, no: string): string {
  if (value === undefined || value === null || value === "") return "";
  if (field.type === "boolean") return value ? yes : no;
  if (field.type === "select") {
    const str = String(value);
    return field.options?.find((opt) => opt.id === str)?.label ?? str;
  }
  if (Array.isArray(value)) return value.map(String).join(", ");
  return String(value);
}

export default function CollectionsScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const router = useRouter();
  const { collectionId } = useLocalSearchParams<{ collectionId?: string }>();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshing, setRefreshing] = useState(false);
  const [creatingList, setCreatingList] = useState(false);
  const [editingRecord, setEditingRecord] = useState<CollectionRecord | "new" | null>(null);

  const listRead = rpcQuery("collections/list", {});
  const listQuery = useScreenQuery(listRead);
  const collections = listQuery.data ?? [];
  const activeCollection = useMemo(
    () => (collectionId ? (collections.find((c) => c.id === collectionId) ?? null) : null),
    [collections, collectionId],
  );

  const recordsRead = rpcQuery("collections/records/list", {
    collectionId: activeCollection?.id ?? "",
  });
  const recordsQuery = useScreenQuery(recordsRead, { enabled: Boolean(activeCollection) });

  const focused = useIsFocused();
  useSpaceChanges(
    "collections",
    () => {
      void refreshRpcQueries("collections/list");
      void refreshRpcQueries("collections/records/list");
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
    stale: [listRead.queryKey],
    onFailed: (cause) => Alert.alert(t`CRM`, errorText(cause, t`Try again.`)),
  });

  const archiveList = useSave({
    save: async (col: Collection, send) => {
      await send("collections/archive", { collectionId: col.id, archived: true });
    },
    stale: [listRead.queryKey],
    onSaved: () => {
      if (router.canGoBack()) router.back();
    },
    closesScreen: true,
    onFailed: (cause) => Alert.alert(t`Could not archive list`, errorText(cause, t`Try again.`)),
  });

  function confirmArchiveList(col: Collection) {
    if (archiveList.pending) return;
    Alert.alert(t`Archive list?`, t`Archived lists are hidden from CRM.`, [
      { text: t`Cancel`, style: "cancel" },
      { text: t`Archive`, style: "destructive", onPress: () => archiveList.run(col) },
    ]);
  }

  useScreenHeader({
    title: activeCollection?.name ?? t`CRM`,
    actions: !listQuery.data
      ? null
      : activeCollection
        ? [
            {
              kind: "icon",
              label: activeCollection.pinned ? t`Unpin` : t`Pin`,
              symbol: activeCollection.pinned ? "pin.slash" : "pin",
              disabled: togglePin.pending,
              onPress: () => togglePin.run(activeCollection),
              Fallback: HeaderPinButtonFallback,
            },
            {
              kind: "icon",
              label: t`Archive list`,
              symbol: "archivebox",
              disabled: archiveList.pending,
              onPress: () => confirmArchiveList(activeCollection),
              Fallback: HeaderArchiveButtonFallback,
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
        <ActivityIndicator />
      </View>
    );
  }

  if (listQuery.error && !listQuery.data) {
    return (
      <View style={[styles.screen, sideInsets]}>
        <LoadFailure
          message={errorText(listQuery.error, t`Could not load CRM.`)}
          onRetry={() => void listQuery.refetch()}
        />
      </View>
    );
  }

  if (!activeCollection) {
    return (
      <>
        <FlatList
          style={[styles.screen, sideInsets]}
          contentContainerStyle={styles.content}
          contentInsetAdjustmentBehavior="automatic"
          data={collections}
          keyExtractor={(item) => item.id}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                void listQuery.refetch().finally(() => setRefreshing(false));
              }}
            />
          }
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>{t`No CRM lists yet`}</Text>
              <Text style={styles.emptyBody}>
                {t`Create a list for contacts, deals, projects, or anything your bots track.`}
              </Text>
              <NativeActionButton
                label={t`New list`}
                fill={false}
                onPress={() => setCreatingList(true)}
                style={styles.emptyAction}
              />
            </View>
          }
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({ pathname: "/collections", params: { collectionId: item.id } })
              }
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            >
              <NativeSymbol
                ios="tablecells"
                android="grid-outline"
                size={18}
                color={native.secondaryLabel}
              />
              <View style={styles.rowBody}>
                <Text numberOfLines={1} style={styles.rowTitle}>
                  {item.name}
                </Text>
                <Text style={styles.rowMeta}>{t`${item.recordCount ?? 0} records`}</Text>
              </View>
              <NativeSymbol
                ios="chevron.right"
                android="chevron-forward"
                size={15}
                color={native.tertiaryLabel}
              />
            </Pressable>
          )}
        />
        <CreateListSheet
          visible={creatingList}
          onClose={() => setCreatingList(false)}
          onCreated={(created) => {
            void listQuery.refetch();
            router.push({ pathname: "/collections", params: { collectionId: created.id } });
          }}
        />
      </>
    );
  }

  if (recordsQuery.error && !recordsQuery.data) {
    return (
      <View style={[styles.screen, sideInsets]}>
        <LoadFailure
          message={errorText(recordsQuery.error, t`Could not load records.`)}
          onRetry={() => void recordsQuery.refetch()}
        />
      </View>
    );
  }

  const records = recordsQuery.data ?? [];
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
              void recordsQuery.refetch().finally(() => setRefreshing(false));
            }}
          />
        }
        ListEmptyComponent={
          recordsQuery.isPending ? (
            <View style={styles.empty}>
              <ActivityIndicator />
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>{t`No records yet`}</Text>
              <NativeActionButton
                label={t`New record`}
                fill={false}
                onPress={() => setEditingRecord("new")}
                style={styles.emptyAction}
              />
            </View>
          )
        }
        renderItem={({ item }) => {
          const title = recordTitle(activeCollection.fields, item, untitled);
          const secondary = summaryField
            ? formatValue(summaryField, item.values[summaryField.id], yes, no)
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
              <NativeSymbol
                ios="chevron.right"
                android="chevron-forward"
                size={15}
                color={native.tertiaryLabel}
              />
            </Pressable>
          );
        }}
      />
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
