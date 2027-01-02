import { Group, Rectangle } from "@expo/ui/swift-ui";
import type { ViewModifier } from "@expo/ui/swift-ui/modifiers";
import {
  foregroundStyle,
  frame,
  listRowBackground,
  listRowInsets,
  listRowSeparator,
  onAppear,
  onDisappear,
  onGeometryChange,
  onScrollPhaseChange,
  refreshable,
  scrollContentBackground,
} from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { findNodeHandle, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AvatarViewport } from "../../lib/bots/avatar-life";
import type { InboxSignal } from "../../lib/inbox/offscreen-unreads";
import { offscreenUnreads } from "../../lib/inbox/offscreen-unreads";
import { readableGutters } from "../../lib/layout/adaptive-layout";
import { useFloatingHeaderInset, useTopBarInset } from "../../lib/layout/floating-header";
import { useMobileTokens } from "../../lib/native/native";
import { canScrollNativeList, scrollNativeListToRow } from "../../lib/native/native-list-scroll";
import { NativeInsetList } from "../native/native-inset-list";
import { NativeListRowContext } from "../native/native-list-row";
import { NativeRow } from "../native/native-row";
import type { OpenSwipe } from "./inbox-swipe-context";
import { InboxSwipeContext } from "./inbox-swipe-context";
import type { NativeInboxListProps } from "./native-inbox-list";
import { UnreadJumpOverlay } from "./unread-jump-overlay";

/** Rows scrolled out of view freeze their avatars, as the list's visible rows tell it. */
function useVisibleRows(viewport: AvatarViewport) {
  const [visible] = useState(() => new Set<string>());
  return useCallback(
    (key: string): ViewModifier[] => [
      onAppear(() => {
        visible.add(key);
        viewport.update(visible);
      }),
      onDisappear(() => {
        visible.delete(key);
        viewport.update(visible);
      }),
    ],
    [viewport, visible],
  );
}

// Keys of the rows around the chats, which say which end of the list is on screen.
const HEADER_KEY = "header";
const FOOTER_KEY = "footer";

/**
 * Pills for unread rows out of view, from the rows the list reports on screen. Its own component,
 * so rows coming and going redraw the pills and not the list.
 */
function NativeJumpPills({
  keys,
  signals,
  viewport,
  topInset,
  bottomInset,
  onJump,
}: {
  keys: readonly string[];
  signals: readonly InboxSignal[];
  viewport: AvatarViewport;
  topInset: number;
  bottomInset: number;
  onJump: (index: number) => void;
}) {
  const visible = useSyncExternalStore(viewport.subscribe, () => {
    const shown = keys.flatMap((key, index) => (viewport.has(key) ? [index] : []));
    if (shown.length > 0) return `${shown[0]}:${shown[shown.length - 1]}`;
    // No chat on screen: an empty range at the edge in view, so every chat counts above or below.
    if (viewport.has(HEADER_KEY)) return "0:-1";
    if (viewport.has(FOOTER_KEY)) return `${keys.length}:${keys.length - 1}`;
    return "";
  });
  const pills = useMemo(() => {
    if (!visible) return {};
    const [first = 0, last = 0] = visible.split(":").map(Number);
    return offscreenUnreads(signals, { first, last });
  }, [signals, visible]);
  // The first pills fade in only once the list has shown rows, as with the FlatList inbox.
  const shown = useRef(false);
  useEffect(() => {
    if (visible) shown.current = true;
  }, [visible]);
  return (
    <UnreadJumpOverlay
      pills={pills}
      topInset={topInset}
      bottomInset={bottomInset}
      animateEntering={shown.current}
      onJump={(_direction, pill) => onJump(pill.index)}
    />
  );
}

/**
 * The iOS inbox as one SwiftUI list: system scrolling, pull to refresh, and each chat row's swipe
 * actions and context menu as rows of this list. Row content stays the shared React Native rows.
 */
export function NativeInboxList<Item>({
  data,
  keyExtractor,
  renderItem,
  isNativeRow,
  header,
  headerKey,
  empty,
  footer,
  sideInsets,
  width,
  avatarViewport,
  onRefresh,
  signals,
  showJumpPills,
  topBar = 0,
  bottomBar = 0,
}: NativeInboxListProps<Item>) {
  const hostRef = useRef(null);
  const openSwipe = useRef<OpenSwipe | null>(null);
  const floatingHeader = useFloatingHeaderInset() > 0;
  const headerInset = useTopBarInset();
  const { top, bottom } = useSafeAreaInsets();
  const visibility = useVisibleRows(avatarViewport);
  // Prefer the list's laid-out width: on a fold the native view can settle before the window
  // width React was given.
  const [laidOutWidth, setLaidOutWidth] = useState<number>();
  const layoutWidth = laidOutWidth && laidOutWidth > 0 ? laidOutWidth : width;
  const column = readableGutters(layoutWidth, sideInsets);
  // The last spacer measures the native row width while it is visible. When it scrolls out of
  // view, use the change in the inbox column's usable width. A status bar on the chat side can
  // change the window's safe area during rotation without taking space from this pane.
  const room = layoutWidth - column.left - column.right;
  const roomRef = useRef(room);
  roomRef.current = room;
  const [measured, setMeasured] = useState<{
    row: number;
    room: number;
    nativeAhead?: boolean;
    settledRow: number;
    settledRoom: number;
  }>();
  // Native layout can report the new row width before `room` updates. Pairing that width with
  // the old room would apply the resize twice once React catches up, which leaves rows wider
  // than a cover display after a fold. Keep the last settled pair so a later gutter report
  // cannot freeze the next offscreen room change.
  useEffect(() => {
    setMeasured((current) => {
      if (!current?.nativeAhead || current.room === room) return current;
      const row = Math.min(current.settledRow + room - current.settledRoom, room);
      return { row, room, settledRow: row, settledRoom: room };
    });
  }, [room]);
  // Cap a cover row that reports a few points past the usable column. Do not cap a width
  // native layout already reported before React's room catches up, or a widen stays clipped.
  const nativeMovedFirst = Boolean(measured?.nativeAhead && measured.room === room);
  const laidOut = !measured
    ? undefined
    : measured.room === room
      ? measured.row
      : measured.nativeAhead
        ? measured.settledRow + room - measured.settledRoom
        : measured.row + room - measured.room;
  const rowWidth = laidOut === undefined || nativeMovedFirst ? laidOut : Math.min(laidOut, room);
  const leadingInset = column.left - sideInsets.left;
  const trailingInset = column.right - sideInsets.right;
  const rowInsets = useMemo(
    () =>
      listRowInsets({
        top: 0,
        leading: leadingInset,
        bottom: 0,
        trailing: trailingInset,
      }),
    [leadingInset, trailingInset],
  );
  const { background } = useMobileTokens();
  const baseRowModifiers = useMemo<ViewModifier[]>(
    () => [rowInsets, listRowSeparator("hidden"), listRowBackground(background)],
    [rowInsets, background],
  );
  const rowContextCache = useMemo(
    () => new Map<string, { modifiers: ViewModifier[]; width: number | undefined }>(),
    // Re-create the cache only when shared row modifiers, width, or visibility callbacks change.
    [baseRowModifiers, rowWidth, visibility],
  );
  const rowContext = (key: string) => {
    let cached = rowContextCache.get(key);
    if (!cached) {
      cached = { modifiers: [...baseRowModifiers, ...visibility(key)], width: rowWidth };
      rowContextCache.set(key, cached);
    }
    return cached;
  };
  // Content around the rows (the activity strip, errors, the end of the list): hosted as is.
  const hosted = (key: string, content: ReactNode, reactKey = key) => (
    <NativeListRowContext.Provider key={reactKey} value={rowContext(key)}>
      <NativeRow>{content}</NativeRow>
    </NativeListRowContext.Provider>
  );
  const measureRow = onGeometryChange((frame) => {
    if (frame.width <= 0) return;
    const currentRoom = roomRef.current;
    setMeasured((current) => {
      if (!current) {
        return {
          row: frame.width,
          room: currentRoom,
          settledRow: frame.width,
          settledRoom: currentRoom,
        };
      }
      if (current.row === frame.width && current.room === currentRoom && !current.nativeAhead) {
        return current;
      }
      // React already moved `room`, or the row now matches it: this is the settled width,
      // including after gutters shrink a wide native report down to the readable column.
      if (
        currentRoom !== current.room ||
        currentRoom !== current.settledRoom ||
        frame.width === currentRoom
      ) {
        return {
          row: frame.width,
          room: currentRoom,
          settledRow: frame.width,
          settledRoom: currentRoom,
        };
      }
      // Width changed while React still has the previous room: native layout moved first.
      return {
        row: frame.width,
        room: currentRoom,
        nativeAhead: true,
        settledRow: current.settledRow,
        settledRoom: current.settledRoom,
      };
    });
  });
  // Under the floating header the list ignores the top and bottom safe area, so it adds both.
  const spacer = (key: string, height: number, measure?: ViewModifier) =>
    height > 0 ? (
      <Group key={key} modifiers={baseRowModifiers}>
        <Rectangle
          modifiers={[
            foregroundStyle(background),
            frame({ height }),
            ...(measure ? [measure] : []),
          ]}
        />
      </Group>
    ) : null;
  const showEmpty = data.length === 0 && Boolean(empty);
  // Outside a native header SwiftUI keeps the top safe area inset, so the spacer adds only the rest.
  const topSpacer = headerInset > 0 ? headerInset : Math.max(0, topBar - top);
  const jumpTopInset = headerInset > 0 ? headerInset : topBar;
  // The list's rows in order, as its collection view numbers them: spacer, header, empty, items.
  const firstItemRow = (topSpacer > 0 ? 1 : 0) + (header ? 1 : 0) + (showEmpty ? 1 : 0);
  const list = (
    <NativeInsetList
      hostRef={hostRef}
      variant="plain"
      background={background}
      modifiers={[
        scrollContentBackground("hidden"),
        refreshable(onRefresh),
        onScrollPhaseChange((phase) => {
          if (phase === "interacting") openSwipe.current?.close();
        }),
      ]}
    >
      {spacer("top", topSpacer, measureRow)}
      {/* Rows wait for the measured width: one laid out before it keeps its first size. */}
      {rowWidth === undefined ? null : (
        <>
          {header
            ? hosted(HEADER_KEY, header, headerKey ? `${HEADER_KEY}:${headerKey}` : HEADER_KEY)
            : null}
          {showEmpty ? hosted("empty", empty) : null}
          {data.map((item) => {
            const key = keyExtractor(item);
            return isNativeRow(item) ? (
              <NativeListRowContext.Provider key={key} value={rowContext(key)}>
                {renderItem({ item })}
              </NativeListRowContext.Provider>
            ) : (
              hosted(key, renderItem({ item }))
            );
          })}
          {footer ? hosted(FOOTER_KEY, footer) : null}
        </>
      )}
      {/* A drag resizes the pane natively before `room` updates, so a new room remounts the
          spacer to measure the row width against it. */}
      {spacer(`bottom:${room}`, (floatingHeader ? bottom + 32 : 32) + bottomBar, measureRow)}
    </NativeInsetList>
  );
  // The list keeps its place in the tree whether or not the pills show, so hiding them (as a
  // refresh does) never rebuilds the native list.
  return (
    <View
      style={{ flex: 1 }}
      onLayout={(event) => {
        const next = event.nativeEvent.layout.width;
        if (next > 0) setLaidOutWidth((current) => (current === next ? current : next));
      }}
    >
      <InboxSwipeContext.Provider value={openSwipe}>{list}</InboxSwipeContext.Provider>
      {showJumpPills && canScrollNativeList ? (
        // Centred over the inbox column.
        <View
          pointerEvents="box-none"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: column.left,
            right: column.right,
          }}
        >
          <NativeJumpPills
            keys={data.map(keyExtractor)}
            signals={signals}
            viewport={avatarViewport}
            topInset={jumpTopInset}
            bottomInset={bottom + bottomBar}
            onJump={(index) => {
              openSwipe.current?.close();
              void scrollNativeListToRow(
                findNodeHandle(hostRef.current) ?? null,
                firstItemRow + index,
              );
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
