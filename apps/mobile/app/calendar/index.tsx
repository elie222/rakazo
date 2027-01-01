import { useLingui } from "@lingui/react/macro";
import type { CalendarEntry } from "@rakazo/contracts";
import { hasLab } from "@rakazo/contracts";
import {
  addDaysLocal,
  entryDayKeys,
  formatEntryDetails,
  formatEntryTime,
  localDateOfDay,
  startOfDayLocal,
} from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { useIsFocused, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import {
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { AskBotButton } from "../../components/bots/ask-bot-button";
import { HeaderAddButtonFallback } from "../../components/native/header-filter-menu";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { WorkspaceAppIllustration } from "../../components/ui/workspace-app-illustration";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { useCalendarWindow } from "../../lib/calendar/calendar-window";
import { NewCalendarEventSheet } from "../../lib/calendar/new-event-sheet";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { useAppForeground } from "../../lib/platform/app-foreground";
import { queryClient, refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

export default function CalendarScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const { windowStart, setEventStart, resetWindow } = useCalendarWindow(focused, foreground);

  useScreenHeader({
    action: {
      kind: "icon",
      label: t`New event`,
      symbol: "plus",
      onPress: () => setCreating(true),
      Fallback: HeaderAddButtonFallback,
    },
  });

  const range = useMemo(() => {
    const to = addDaysLocal(windowStart, 30);
    return { from: windowStart.toISOString(), to: to.toISOString(), toDate: to };
  }, [windowStart]);

  const meQuery = useQuery(rpcQuery("me"), queryClient);
  const collectionsEnabled = true;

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
      for (const key of entryDayKeys(entry.startsAt, entry.endsAt, [
        windowStart,
        addDaysLocal(range.toDate, -1),
      ])) {
        const day = localDateOfDay(key);
        const item = { key: `${key}:${entry.id}`, entry };
        const existing = grouped.get(key);
        if (existing) {
          existing.data.push(item);
        } else {
          grouped.set(key, {
            title: day.toLocaleDateString(dateLocale, {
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
  }, [query.data, range.toDate, windowStart, dateLocale]);

  const allDayLabel = t`All day`;
  const doneLabel = t`Done`;

  function openEntry(entry: CalendarEntry) {
    const when = formatEntryDetails(entry, allDayLabel, dateLocale);
    if (entry.status === "done") when.push(doneLabel);
    const detail = [when.join("\n"), entry.notes].filter(Boolean).join("\n\n");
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
        onPress: () =>
          Alert.alert(t`Delete calendar entry?`, t`This removes the entry from your calendar.`, [
            { text: t`Cancel`, style: "cancel" },
            { text: t`Delete`, style: "destructive", onPress: () => remove.run(recordId) },
          ]),
      });
    }
    if (entry.collectionId && collectionsEnabled) {
      const collectionId = entry.collectionId;
      buttons.push({
        text: t`Open in Lists`,
        onPress: () => router.push({ pathname: "/collections", params: { collectionId } }),
      });
    }
    // Android alerts fit three buttons. Back or tapping outside closes a full one.
    const full = Platform.OS === "android" && buttons.length === 3;
    Alert.alert(
      entry.title,
      detail || undefined,
      full ? buttons : [...buttons, { text: t`Close`, style: "cancel" }],
      { cancelable: true },
    );
  }

  if (query.isPending && !query.data) {
    return (
      <View style={styles.center}>
        <LoadingIndicator />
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
              resetWindow();
              void query.refetch().finally(() => setRefreshing(false));
            }}
          />
        }
        ListEmptyComponent={
          <EmptyState
            media={<WorkspaceAppIllustration app="calendar" />}
            title={t`Nothing scheduled`}
            action={{
              label: t`New event`,
              prominence: "primary",
              onPress: () => setCreating(true),
            }}
          >
            <AskBotButton prompt={t`Schedule an event on my calendar for `} />
          </EmptyState>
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
              <Text
                numberOfLines={1}
                style={[styles.rowTitle, item.entry.status === "done" && styles.rowTitleDone]}
                accessibilityLabel={
                  item.entry.status === "done" ? `${item.entry.title}, ${doneLabel}` : undefined
                }
              >
                {item.entry.title}
              </Text>
              {item.entry.notes ? (
                <Text numberOfLines={1} style={styles.rowNotes}>
                  {item.entry.notes}
                </Text>
              ) : null}
            </View>
            <Text style={styles.rowTime}>
              {formatEntryTime(item.entry, allDayLabel, dateLocale)}
            </Text>
          </Pressable>
        )}
      />
      <NewCalendarEventSheet
        visible={creating}
        onClose={() => setCreating(false)}
        onCreated={(savedStartsAt) => {
          const eventDate = new Date(savedStartsAt);
          if (!Number.isNaN(eventDate.getTime())) {
            const eventDay = startOfDayLocal(eventDate);
            if (
              eventDay.getTime() < windowStart.getTime() ||
              eventDay.getTime() >= range.toDate.getTime()
            ) {
              setEventStart(eventDate);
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
    rowTitleDone: {
      color: native.secondaryLabel,
      textDecorationLine: "line-through",
    },
    rowNotes: {
      fontSize: 13,
      color: native.secondaryLabel,
    },
    rowTime: {
      maxWidth: "50%",
      textAlign: "right",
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
