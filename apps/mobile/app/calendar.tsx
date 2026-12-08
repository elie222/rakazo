import { useLingui } from "@lingui/react/macro";
import type { CalendarEntry } from "@rakazo/contracts";
import { useIsFocused, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { LoadFailure } from "../components/ui/load-failure";
import { useSpaceChanges } from "../lib/api/roster-signals";
import { errorText } from "../lib/api/user-error";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useThemedStyles } from "../lib/native/native";
import { refreshRpcQueries, rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function dayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatEntryTime(entry: CalendarEntry): string {
  if (entry.allDay) return "All day";
  return new Date(entry.startsAt).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function CalendarScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshing, setRefreshing] = useState(false);

  const range = useMemo(() => {
    const from = startOfToday();
    const to = addDays(from, 30);
    return { from: from.toISOString(), to: to.toISOString() };
  }, []);

  const rangeRead = rpcQuery("calendar/range", range);
  const query = useScreenQuery(rangeRead);
  const focused = useIsFocused();
  useSpaceChanges("collections", () => refreshRpcQueries("calendar/range"), focused);
  useSpaceChanges("routines", () => refreshRpcQueries("calendar/range"), focused);
  useSpaceChanges("meetings", () => refreshRpcQueries("calendar/range"), focused);

  const updateStatus = useSave({
    save: async (input: { recordId: string; status: "done" | "cancelled" }, send) => {
      await send("calendar/updateEntry", input);
    },
    stale: [rangeRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Calendar`, errorText(cause, t`Try again.`)),
  });

  const remove = useSave({
    save: async (recordId: string, send) => {
      await send("calendar/deleteEntry", { recordId });
    },
    stale: [rangeRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Calendar`, errorText(cause, t`Try again.`)),
  });

  const sections = useMemo(() => {
    const entries = query.data ?? [];
    const grouped = new Map<string, { title: string; data: CalendarEntry[] }>();
    for (const entry of entries) {
      const date = new Date(entry.startsAt);
      const key = dayKey(date);
      const existing = grouped.get(key);
      if (existing) {
        existing.data.push(entry);
      } else {
        grouped.set(key, {
          title: date.toLocaleDateString(undefined, {
            weekday: "long",
            month: "short",
            day: "numeric",
          }),
          data: [entry],
        });
      }
    }
    return [...grouped.values()];
  }, [query.data]);

  function openEntry(entry: CalendarEntry) {
    const detail = [formatEntryTime(entry), entry.notes].filter(Boolean).join("\n\n");
    const buttons: Array<{
      text: string;
      style?: "default" | "cancel" | "destructive";
      onPress?: () => void;
    }> = [];
    if (entry.editable && entry.recordId) {
      const recordId = entry.recordId;
      if (entry.status !== "done") {
        buttons.push({
          text: t`Mark done`,
          onPress: () => updateStatus.run({ recordId, status: "done" }),
        });
      }
      buttons.push({
        text: t`Delete`,
        style: "destructive",
        onPress: () => remove.run(recordId),
      });
    }
    if (entry.collectionId) {
      const collectionId = entry.collectionId;
      buttons.push({
        text: t`Open collection`,
        onPress: () => router.push({ pathname: "/collections", params: { collectionId } }),
      });
    }
    buttons.push({ text: t`Close`, style: "cancel" });
    Alert.alert(entry.title, detail || undefined, buttons);
  }

  if (query.isPending && !query.data) {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  }

  if (query.error && !query.data) {
    return (
      <View style={[styles.screen, sideInsets]}>
        <LoadFailure
          message={errorText(query.error, t`Could not load calendar.`)}
          onRetry={() => void query.refetch()}
        />
      </View>
    );
  }

  return (
    <SectionList
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      sections={sections}
      keyExtractor={(item) => item.id}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void query.refetch().finally(() => setRefreshing(false));
          }}
        />
      }
      ListEmptyComponent={
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>{t`Nothing scheduled`}</Text>
          <Text style={styles.emptyBody}>
            {t`Upcoming entries, daily routines, and meetings appear here.`}
          </Text>
        </View>
      }
      renderSectionHeader={({ section }) => (
        <Text style={styles.sectionHeader}>{section.title}</Text>
      )}
      renderItem={({ item }) => (
        <Pressable
          accessibilityRole="button"
          onPress={() => openEntry(item)}
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
        >
          <View style={styles.rowBody}>
            <Text numberOfLines={1} style={styles.rowTitle}>
              {item.title}
            </Text>
            {item.notes ? (
              <Text numberOfLines={1} style={styles.rowNotes}>
                {item.notes}
              </Text>
            ) : null}
          </View>
          <Text style={styles.rowTime}>{formatEntryTime(item)}</Text>
        </Pressable>
      )}
    />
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
      paddingBottom: 32,
      gap: 4,
    },
    center: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: native.page,
    },
    sectionHeader: {
      fontSize: 13,
      fontWeight: "600",
      color: native.secondaryLabel,
      paddingTop: 16,
      paddingBottom: 6,
      paddingHorizontal: 4,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: 12,
      backgroundColor: native.groupedCell,
      marginBottom: 6,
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
    rowNotes: {
      fontSize: 13,
      color: native.secondaryLabel,
    },
    rowTime: {
      fontSize: 13,
      color: native.secondaryLabel,
      fontVariant: ["tabular-nums"],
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
  });
}
