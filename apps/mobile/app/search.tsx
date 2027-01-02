import { useLingui } from "@lingui/react/macro";
import { useLatestGate, useTimeout } from "@rakazo/chat-ui/hooks";
import { botColors, typeScale } from "@rakazo/ui-tokens";
import type { NativeStackNavigationProp } from "expo-router";
import { useFocusEffect, useNavigation, useRouter } from "expo-router";
import type { ReactElement } from "react";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { StyleProp, TextInputInstance, TextStyle } from "react-native";
import {
  AccessibilityInfo,
  Alert,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BotAvatar } from "../components/bots/bot-avatar";
import { GroupAvatar } from "../components/bots/group-avatar";
import { GlassIconButton } from "../components/native/glass-icon-button";
import { NativeSymbol } from "../components/native/native-symbol";
import { EmptyState } from "../components/ui/empty-state";
import { FilterChips } from "../components/ui/filter-chips";
import { LoadFailure } from "../components/ui/load-failure";
import { currentApiBase, selectedSpaceId, spaceSelectionSeq } from "../lib/api/api";
import { selectSpace } from "../lib/api/api-server";
import { currentSessionGeneration } from "../lib/api/session";
import { mobileTokens, resolveMobileAppearance } from "../lib/appearance/appearance";
import { CallKeyboardContext } from "../lib/calls/call-keyboard-context";
import { useUiLocale } from "../lib/i18n/i18n";
import { readableGutters } from "../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../lib/layout/content-bottom-inset";
import { native, useThemedStyles } from "../lib/native/native";
import { getSearchInbox, subscribeSearchInbox } from "../lib/search/search-inbox";
import type { SearchFilter, SearchSheetRow } from "../lib/search/search-sheet";
import { searchSheetRows } from "../lib/search/search-sheet";
import { useSearch } from "../lib/search/use-search";
import { selectSpaceAcrossOrganizations } from "../lib/spaces/organizations";

const kindIcons = {
  conversation: { ios: "bubble.left.and.bubble.right", android: "chatbubbles-outline" },
  message: { ios: "bubble.left", android: "chatbubble-outline" },
  file: { ios: "doc", android: "document-outline" },
  link: { ios: "link", android: "link-outline" },
  routine: { ios: "clock.arrow.circlepath", android: "time-outline" },
} as const;

export default function SearchSheet() {
  const { t } = useLingui();
  const locale = useUiLocale();
  const router = useRouter();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const styles = useThemedStyles(createStyles);
  const tokens = mobileTokens();
  const appearance = resolveMobileAppearance();
  const insets = useSafeAreaInsets();
  const contentBottomInset = useContentBottomInset();
  const rootAvoidsKeyboard = useContext(CallKeyboardContext);
  const gutters = readableGutters(useWindowDimensions().width, insets);
  const field = useRef<TextInputInstance>(null);
  const opening = useRef(false);
  const attempt = useLatestGate();
  const rollback = useRef<{ from: number; to: number; target: string | null } | null>(null);
  const focused = useRef(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SearchFilter>("all");
  const spaces = useSyncExternalStore(subscribeSearchInbox, getSearchInbox);
  const kind =
    filter === "all" ? undefined : filter === "bot" || filter === "group" ? "conversation" : filter;
  const { hits, loading, error, retry } = useSearch(query, { kind });
  const rows = useMemo(
    () => searchSheetRows(spaces, query, hits, filter),
    [spaces, query, hits, filter, locale],
  );
  // Only bots and groups are listed before anything is typed.
  const awaitsQuery = !query.trim() && Boolean(kind) && kind !== "conversation";
  // The search field keeps focus, so tell screen readers once when a typed query finishes with no
  // rows. Keyed to the loading edge: `loading` only falls after a response, so a query typed before
  // its debounce ends (or cleared mid-search) is never announced.
  const searching = useRef(false);
  useEffect(() => {
    if (loading) {
      searching.current = true;
    } else if (searching.current) {
      searching.current = false;
      if (query.trim() && !error && rows.length === 0) {
        AccessibilityInfo.announceForAccessibility(t`No results`);
      }
    }
  }, [loading]);

  const cancelOpen = useCallback(() => {
    attempt.invalidate();
    focused.current = false;
    opening.current = true;
  }, [attempt]);

  useFocusEffect(
    useCallback(() => {
      const arm = () => {
        focused.current = true;
        opening.current = false;
      };
      arm();
      // A native dismissal blurs the sheet only once its animation ends, so a pending open is
      // cancelled as soon as the sheet starts closing, and re-armed if the gesture is abandoned.
      const unsubscribe = navigation.addListener("transitionStart", (event) => {
        if (event.data.closing) cancelOpen();
        else arm();
      });
      return () => {
        cancelOpen();
        unsubscribe();
      };
    }, [navigation, cancelOpen]),
  );

  // Native formSheet may finish attaching after TextInput's autoFocus runs.
  useTimeout(() => {
    if (focused.current && !opening.current) field.current?.focus();
  }, 350);

  const open = async (row: SearchSheetRow) => {
    if (!focused.current || opening.current) return;
    opening.current = true;
    const isLatest = attempt.begin();
    const isCurrent = () => focused.current && isLatest();
    let previousSpaceId = selectedSpaceId();
    const initialSeq = spaceSelectionSeq();
    const generation = currentSessionGeneration();
    const apiBase = currentApiBase();
    let selected = false;
    let selectionSeq: number | undefined;
    let navigated = false;
    try {
      if (row.spaceId) {
        selected = await selectSpaceAcrossOrganizations(row.spaceId, async (spaceId) => {
          const seq = spaceSelectionSeq();
          if (!isCurrent()) return false;
          const restore = rollback.current?.to === seq ? rollback.current : null;
          if (initialSeq !== seq && restore?.from !== initialSeq) return false;
          // Restoration claims its sequence before storage cleanup changes the selected space.
          previousSpaceId = restore ? restore.target : selectedSpaceId();
          const selection = selectSpace(spaceId);
          selectionSeq = spaceSelectionSeq();
          return selection;
        });
        if (
          !isCurrent() ||
          generation !== currentSessionGeneration() ||
          apiBase !== currentApiBase() ||
          selectionSeq !== spaceSelectionSeq() ||
          (selected && selectedSpaceId() !== row.spaceId)
        )
          return;
        if (!selected) {
          Alert.alert(t`Could not switch spaces`, t`Try again.`);
          return;
        }
      }
      await KeyboardController.dismiss();
      if (
        !isCurrent() ||
        generation !== currentSessionGeneration() ||
        apiBase !== currentApiBase() ||
        (selectionSeq ?? initialSeq) !== spaceSelectionSeq() ||
        (selectionSeq !== undefined && selectedSpaceId() !== row.spaceId)
      )
        return;
      // Replace removes the sheet from history while preserving messageId search jumps.
      navigated = true;
      router.replace(row.destination);
    } finally {
      // Native dismissal can outlive the switch; newer selections (even pending) own it now.
      if (
        !navigated &&
        !isCurrent() &&
        selected &&
        selectionSeq === spaceSelectionSeq() &&
        previousSpaceId !== row.spaceId &&
        selectedSpaceId() === row.spaceId &&
        generation === currentSessionGeneration() &&
        apiBase === currentApiBase()
      ) {
        const restored = selectSpace(previousSpaceId ?? "");
        rollback.current = { from: selectionSeq, to: spaceSelectionSeq(), target: previousSpaceId };
        await restored.catch(() => false);
      }
      if (isCurrent()) opening.current = false;
    }
  };

  // Preserve this container so the native sheet does not stretch the list over the header.
  return (
    <View
      collapsable={false}
      style={[styles.screen, { paddingTop: Platform.OS === "ios" ? 16 : insets.top + 8 }]}
    >
      <View
        style={[styles.top, { marginLeft: 16 + gutters.left, marginRight: 16 + gutters.right }]}
      >
        <GlassIconButton
          testID="search-sheet-close"
          accessibilityLabel={t`Close`}
          ios="xmark"
          android="close"
          size={44}
          color={tokens.foreground}
          fallbackStyle={{ backgroundColor: tokens.muted }}
          onPress={() => {
            cancelOpen();
            router.back();
          }}
        />
        <View style={styles.fieldPill}>
          <NativeSymbol
            ios="magnifyingglass"
            android="search"
            size={17}
            color={tokens.mutedForeground}
          />
          <TextInput
            ref={field}
            testID="search-sheet-field"
            accessibilityLabel={t`Search`}
            autoFocus
            value={query}
            onChangeText={setQuery}
            placeholder={t`Search`}
            placeholderTextColor={tokens.mutedForeground}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            keyboardAppearance={appearance}
            clearButtonMode="while-editing"
            style={styles.field}
          />
          {Platform.OS === "android" && query ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Clear`}
              hitSlop={8}
              onPress={() => {
                setQuery("");
                field.current?.focus();
              }}
              style={({ pressed }) => [styles.clear, pressed && styles.pressed]}
            >
              <NativeSymbol
                ios="xmark.circle.fill"
                android="close-circle"
                size={20}
                color={tokens.mutedForeground}
              />
            </Pressable>
          ) : null}
        </View>
      </View>
      <FilterChips
        value={filter}
        onChange={setFilter}
        style={styles.filters}
        contentStyle={{ paddingLeft: 16 + gutters.left, paddingRight: 16 + gutters.right }}
        options={[
          { value: "all", label: t`All` },
          { value: "message", label: t`Messages` },
          { value: "bot", label: t`Bots` },
          { value: "group", label: t`Group Chats` },
          { value: "file", label: t`Files` },
          { value: "routine", label: t`Routines` },
        ]}
      />
      <FlatList
        data={rows}
        keyExtractor={searchRowKey}
        automaticallyAdjustKeyboardInsets={!rootAvoidsKeyboard}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingLeft: gutters.left,
          paddingRight: gutters.right,
          paddingBottom: contentBottomInset + 16,
        }}
        ListEmptyComponent={
          error || awaitsQuery ? undefined : (
            <EmptyState message={loading ? t`Searching…` : t`No results`} />
          )
        }
        ListFooterComponent={
          error ? (
            <LoadFailure
              message={error}
              actionLabel={t`Try again`}
              centered
              style={styles.failure}
              onRetry={retry}
            />
          ) : undefined
        }
        renderItem={({ item }) => (
          <SearchResultRow
            item={item}
            query={query}
            styles={styles}
            mutedForeground={tokens.mutedForeground}
            onOpen={open}
          />
        )}
      />
    </View>
  );
}

function searchRowKey(row: SearchSheetRow) {
  return row.key;
}

const SearchResultRow = memo(function SearchResultRow({
  item,
  query,
  styles,
  mutedForeground,
  onOpen,
}: {
  item: SearchSheetRow;
  query: string;
  styles: ReturnType<typeof createStyles>;
  mutedForeground: string;
  onOpen: (row: SearchSheetRow) => Promise<void>;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[item.title, item.label, item.preview].filter(Boolean).join(", ")}
      onPress={() => void onOpen(item)}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      {item.group ? (
        <GroupAvatar members={item.group.members} size={54} />
      ) : item.bot ? (
        <BotAvatar
          identity={item.bot.id}
          color={item.bot.color || botColors[3]}
          avatarSet={item.bot.avatarSet}
          status={item.bot.status}
        />
      ) : (
        <View style={styles.neutralAvatar}>
          <NativeSymbol {...kindIcons[item.kind]} color={mutedForeground} size={24} />
        </View>
      )}
      <View style={styles.body}>
        <View style={styles.rowTop}>
          <Text numberOfLines={1} style={styles.name}>
            {item.title}
          </Text>
          <Text style={styles.time}>{item.label}</Text>
        </View>
        {/* Two lines, so the matched words fit after the text before them. */}
        <Text numberOfLines={2} style={styles.preview}>
          {highlightSearchPreview(item.preview, query, styles.previewMatch)}
        </Text>
      </View>
    </Pressable>
  );
});

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    top: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 12 },
    filters: { flexShrink: 0, marginBottom: 8 },
    fieldPill: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      borderRadius: 22,
      paddingHorizontal: 12,
      backgroundColor: tokens.muted,
    },
    field: {
      flex: 1,
      minHeight: 44,
      paddingVertical: 10,
      color: native.label,
      fontSize: 17,
      writingDirection: "auto",
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 16,
      paddingVertical: 10,
      gap: 12,
    },
    pressed: { opacity: 0.55 },
    clear: { minWidth: 32, minHeight: 44, alignItems: "center", justifyContent: "center" },
    neutralAvatar: {
      width: 54,
      height: 54,
      borderRadius: 27,
      backgroundColor: tokens.muted,
      alignItems: "center",
      justifyContent: "center",
    },
    body: { flex: 1, minWidth: 0, gap: 2 },
    rowTop: { flexDirection: "row", alignItems: "center", gap: 8 },
    // Result rows match the inbox rows.
    name: {
      flex: 1,
      color: native.label,
      ...typeScale.cardTitle,
      writingDirection: "auto",
    },
    time: { color: native.secondaryLabel, ...typeScale.caption },
    preview: {
      color: native.secondaryLabel,
      ...typeScale.secondary,
      writingDirection: "auto",
    },
    previewMatch: {
      color: native.label,
      fontWeight: "600",
    },
    empty: { color: native.secondaryLabel, fontSize: 16, paddingHorizontal: 20, paddingTop: 28 },
    failure: { alignItems: "flex-start", gap: 12, paddingHorizontal: 20, paddingTop: 28 },
    error: { color: tokens.destructive, fontSize: 14 },
  });
}

function highlightSearchPreview(preview: string, query: string, matchStyle: StyleProp<TextStyle>) {
  const needle = query.trim();
  if (!needle) return preview;
  const lowerPreview = preview.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: Array<string | ReactElement> = [];
  let start = 0;
  let matchIndex = lowerPreview.indexOf(lowerNeedle, start);
  while (matchIndex !== -1) {
    if (matchIndex > start) parts.push(preview.slice(start, matchIndex));
    parts.push(
      <Text key={matchIndex} style={matchStyle}>
        {preview.slice(matchIndex, matchIndex + needle.length)}
      </Text>,
    );
    start = matchIndex + needle.length;
    matchIndex = lowerPreview.indexOf(lowerNeedle, start);
  }
  if (parts.length === 0) return preview;
  if (start < preview.length) parts.push(preview.slice(start));
  return parts;
}
