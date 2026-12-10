import { useLingui } from "@lingui/react/macro";
import type { CalendarEntry } from "@rakazo/contracts";
import { hasLab } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useIsFocused, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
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
import { HeaderAddButtonFallback } from "../../components/native/header-filter-menu";
import { NativeActionButton } from "../../components/native/native-action-button";
import { LoadFailure } from "../../components/ui/load-failure";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { NewCalendarEventSheet } from "../../lib/calendar/new-event-sheet";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { queryClient, refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfToday(): Date {
  return startOfDay(new Date());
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

function entryDaysInWindow(entry: CalendarEntry, windowStart: Date, windowEnd: Date): Date[] {
  const startDate = new Date(entry.startsAt);
  if (Number.isNaN(startDate.getTime())) return [];
  const startDay = startOfDay(startDate);
  let lastDay = startDay;

  if (entry.endsAt) {
    const endDate = new Date(entry.endsAt);
    if (!Number.isNaN(endDate.getTime()) && endDate.getTime() > startDay.getTime()) {
      const endMidnight =
        endDate.getHours() === 0 &&
        endDate.getMinutes() === 0 &&
        endDate.getSeconds() === 0 &&
        endDate.getMilliseconds() === 0;
      const candidate = endMidnight ? addDays(startOfDay(endDate), -1) : startOfDay(endDate);
      if (candidate.getTime() > lastDay.getTime()) lastDay = candidate;
    }
  }

  const lastWindowDay = addDays(windowEnd, -1);
  const from = startDay.getTime() < windowStart.getTime() ? windowStart : startDay;
  const to = lastDay.getTime() > lastWindowDay.getTime() ? lastWindowDay : lastDay;
  if (from.getTime() > to.getTime()) return [];

  const days: Date[] = [];
  for (let day = from; day.getTime() <= to.getTime(); day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

function formatEntryTime(entry: CalendarEntry, allDayLabel: string): string {
  if (entry.allDay) return allDayLabel;
  return new Date(entry.startsAt).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function CalendarScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [windowStart, setWindowStart] = useState(() => startOfToday());
  const focused = useIsFocused();

  useScreenHeader({
    action: {
      kind: "icon",
      label: t`New event`,
      symbol: "plus",
      onPress: () => setCreating(true),
      Fallback: HeaderAddButtonFallback,
    },
  });

  useEffect(() => {
    if (!focused) return;
    const today = startOfToday();
    setWindowStart((prev) => (dayKey(prev) === dayKey(today) ? prev : today));
  }, [focused]);

  const range = useMemo(() => {
    const to = addDays(windowStart, 30);
    return { from: windowStart.toISOString(), to: to.toISOString(), toDate: to };
  }, [windowStart]);

  const meQuery = useQuery(rpcQuery("me"), queryClient);
  const collectionsEnabled = hasLab(meQuery.data?.labs, "collections");

  const rangeRead = rpcQuery("calendar/range", { from: range.from, to: range.to });
  const query = useScreenQuery(rangeRead);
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
    const grouped = new Map<
      string,
      { title: string; data: Array<{ key: string; entry: CalendarEntry }> }
    >();
    for (const entry of entries) {
      for (const day of entryDaysInWindow(entry, windowStart, range.toDate)) {
        const key = dayKey(day);
        const item = { key: `${key}:${entry.id}`, entry };
        const existing = grouped.get(key);
        if (existing) {
          existing.data.push(item);
        } else {
          grouped.set(key, {
            title: day.toLocaleDateString(undefined, {
              weekday: "long",
              month: "short",
              day: "numeric",
            }),
            data: [item],
          });
        }
      }
    }
    return [...grouped.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, section]) => section);
  }, [query.data, range.toDate, windowStart]);

  const allDayLabel = t`All day`;

  function openEntry(entry: CalendarEntry) {
    const detail = [formatEntryTime(entry, allDayLabel), entry.notes].filter(Boolean).join("\n\n");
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
    if (entry.collectionId && collectionsEnabled) {
      const collectionId = entry.collectionId;
      buttons.push({
        text: t`Open in CRM`,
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
    <>
      <SectionList
        style={[styles.screen, sideInsets]}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        sections={sections}
        keyExtractor={(item) => item.key}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              const today = startOfToday();
              setWindowStart((prev) => (dayKey(prev) === dayKey(today) ? prev : today));
              void query.refetch().finally(() => setRefreshing(false));
            }}
          />
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>{t`Nothing scheduled`}</Text>
            <Text style={styles.emptyBody}>
              {t`Upcoming events, daily routines, and meetings appear here.`}
            </Text>
            <NativeActionButton
              label={t`New event`}
              fill={false}
              onPress={() => setCreating(true)}
              style={styles.emptyAction}
            />
          </View>
        }
        renderSectionHeader={({ section }) => (
          <Text style={styles.sectionHeader}>{section.title}</Text>
        )}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            onPress={() => openEntry(item.entry)}
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          >
            <View style={styles.rowBody}>
              <Text numberOfLines={1} style={styles.rowTitle}>
                {item.entry.title}
              </Text>
              {item.entry.notes ? (
                <Text numberOfLines={1} style={styles.rowNotes}>
                  {item.entry.notes}
                </Text>
              ) : null}
            </View>
            <Text style={styles.rowTime}>{formatEntryTime(item.entry, allDayLabel)}</Text>
          </Pressable>
        )}
      />
      <NewCalendarEventSheet
        visible={creating}
        onClose={() => setCreating(false)}
        onCreated={(savedStartsAt) => {
          const eventDate = new Date(savedStartsAt);
          if (!Number.isNaN(eventDate.getTime())) {
            const eventDay = startOfDay(eventDate);
            if (
              eventDay.getTime() < windowStart.getTime() ||
              eventDay.getTime() >= range.toDate.getTime()
            ) {
              setWindowStart(eventDay);
            }
          }
          void refreshRpcQueries("calendar/range");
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
    emptyAction: {
      marginTop: 8,
    },
  });
}
