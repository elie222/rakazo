import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import { botColors, typeScale } from "@rakazo/ui-tokens";
import type { NativeStackNavigationProp } from "expo-router";
import { useFocusEffect, useNavigation, useRouter } from "expo-router";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { TextInputInstance } from "react-native";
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
import { BotAvatar } from "../../components/bots/bot-avatar";
import { GroupAvatar } from "../../components/bots/group-avatar";
import { GlassIconButton } from "../../components/native/glass-icon-button";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSymbol } from "../../components/native/native-symbol";
import { currentApiBase, selectedSpaceId, spaceSelectionSeq } from "../../lib/api/api";
import { selectSpace } from "../../lib/api/api-server";
import { currentSessionGeneration } from "../../lib/api/session";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { useUiLocale } from "../../lib/i18n/i18n";
import { readableGutters } from "../../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../../lib/layout/content-bottom-inset";
import { useTopBarInset } from "../../lib/layout/floating-header";
import { native, useThemedStyles } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import { useHeaderSearch } from "../../lib/navigation/screen-header";
import { getSearchInbox, subscribeSearchInbox } from "../../lib/search/search-inbox";
import type { SearchSheetRow } from "../../lib/search/search-sheet";
import { searchSheetRows } from "../../lib/search/search-sheet";
import { useSearch } from "../../lib/search/use-search";

const kindIcons = {
  conversation: { ios: "bubble.left.and.bubble.right", android: "chatbubbles-outline" },
  message: { ios: "bubble.left", android: "chatbubble-outline" },
  file: { ios: "doc", android: "document-outline" },
  link: { ios: "link", android: "link-outline" },
  routine: { ios: "clock.arrow.circlepath", android: "time-outline" },
} as const;

/** Search as a sheet over the app, or (`inTab`) as the tab bar's search tab. */
export default function SearchSheet({ inTab = false }: { inTab?: boolean }) {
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
  const attempt = useRef(0);
  const focused = useRef(false);
  const [query, setQuery] = useState("");
  // As the search tab on iOS 26, the system search field takes the tab bar's place.
  const nativeSearch = inTab && Platform.OS === "ios" && iosAtLeast(26);
  // The glass header floats over the screen, so the results start under it.
  const topBarInset = useTopBarInset();
  useHeaderSearch({ placeholder: t`Search`, shown: nativeSearch, onChange: setQuery });
  const spaces = useSyncExternalStore(subscribeSearchInbox, getSearchInbox);
  const { hits, loading, error, retry } = useSearch(query);
  const rows = useMemo(() => searchSheetRows(spaces, query, hits), [spaces, query, hits, locale]);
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
    attempt.current += 1;
    focused.current = false;
    opening.current = true;
  }, []);

  useFocusEffect(
    useCallback(() => {
      const arm = () => {
        focused.current = true;
        opening.current = false;
      };
      arm();
      // As a tab it stays mounted, so coming back to it focuses the field again (iOS 26's search
      // tab focuses its own field).
      if (inTab && !nativeSearch) field.current?.focus();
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
    }, [navigation, cancelOpen, inTab, nativeSearch]),
  );

  // Native formSheet may finish attaching after TextInput's autoFocus runs.
  useTimeout(() => {
    if (focused.current && !opening.current) field.current?.focus();
  }, 350);

  const open = async (row: SearchSheetRow) => {
    if (!focused.current || opening.current) return;
    opening.current = true;
    const currentAttempt = ++attempt.current;
    const isCurrent = () => focused.current && attempt.current === currentAttempt;
    const previousSpaceId = selectedSpaceId();
    const generation = currentSessionGeneration();
    const apiBase = currentApiBase();
    let selected = false;
    let selectionSeq: number | undefined;
    let navigated = false;
    try {
      if (row.spaceId) {
        const selection = selectSpace(row.spaceId);
        selectionSeq = spaceSelectionSeq();
        selected = await selection;
        if (
          !isCurrent() ||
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
        (selectionSeq !== undefined &&
          (selectionSeq !== spaceSelectionSeq() || selectedSpaceId() !== row.spaceId))
      )
        return;
      // Replace removes the sheet from history while preserving messageId search jumps; the tab
      // stays, so the chat opens over it.
      navigated = true;
      if (inTab) router.push(row.destination);
      else router.replace(row.destination);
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
        await selectSpace(previousSpaceId ?? "").catch(() => false);
      }
      if (isCurrent()) opening.current = false;
    }
  };

  // Preserve this container so the native sheet does not stretch the list over the header.
  return (
    <View
      collapsable={false}
      style={[
        styles.screen,
        {
          paddingTop: nativeSearch
            ? topBarInset + 8
            : Platform.OS === "ios" && !inTab
              ? 16
              : insets.top + 8,
        },
      ]}
    >
      {nativeSearch ? null : (
        <View
          style={[styles.top, { marginLeft: 16 + gutters.left, marginRight: 16 + gutters.right }]}
        >
          {inTab ? null : (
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
          )}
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
      )}
      <FlatList
        data={rows}
        keyExtractor={(row) => row.key}
        automaticallyAdjustKeyboardInsets={!rootAvoidsKeyboard}
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingLeft: gutters.left,
          paddingRight: gutters.right,
          paddingBottom: contentBottomInset + 16,
        }}
        ListEmptyComponent={
          error ? undefined : (
            <Text style={styles.empty}>{loading ? t`Searching…` : t`No results`}</Text>
          )
        }
        ListFooterComponent={
          error ? (
            <View style={styles.failure}>
              <Text accessibilityRole="alert" style={styles.error}>
                {error}
              </Text>
              <NativeActionButton
                label={t`Try again`}
                prominence="secondary"
                size="compact"
                onPress={retry}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[item.title, item.label, item.preview].filter(Boolean).join(", ")}
            onPress={() => void open(item)}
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
                <NativeSymbol {...kindIcons[item.kind]} color={tokens.mutedForeground} size={24} />
              </View>
            )}
            <View style={styles.body}>
              <View style={styles.rowTop}>
                <Text numberOfLines={1} style={styles.name}>
                  {item.title}
                </Text>
                <Text style={styles.time}>{item.label}</Text>
              </View>
              {/* A chat's preview is one line, as in Chats; a match gets two, so the matched words
                  fit after the text before them. */}
              <Text numberOfLines={item.chat ? 1 : 2} style={styles.preview}>
                {item.preview}
              </Text>
            </View>
          </Pressable>
        )}
      />
    </View>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    top: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 12 },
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
    empty: { color: native.secondaryLabel, fontSize: 16, paddingHorizontal: 20, paddingTop: 28 },
    failure: { alignItems: "flex-start", gap: 12, paddingHorizontal: 20, paddingTop: 28 },
    error: { color: tokens.destructive, fontSize: 14 },
  });
}
