import type { ReactElement } from "react";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ListViewToken } from "react-native";
import { FlatList, RefreshControl } from "react-native";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import { AvatarViewportScope, createAvatarViewport } from "../../lib/bots/avatar-life";
import { mobileLogoAvatarActivity } from "../../lib/bots/logo-avatar-activity";
import { inboxHasNoChats, inboxSignal } from "../../lib/inbox/inbox-spaces";
import { readableGutters } from "../../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../../lib/layout/content-bottom-inset";
import { useTopBarInset } from "../../lib/layout/floating-header";
import { native, useThemedStyles } from "../../lib/native/native";
import type { ListRow } from "./account-inboxes";
import { listRowKey } from "./account-inboxes";
import { SWIPE_ROWS } from "./inbox-render-item";
import { createInboxStyles, inboxListPadding } from "./inbox-styles";
import { NativeInboxList } from "./native-inbox-list";
import { useUnreadJumpPills } from "./unread-jump-overlay";

/** A row counts as on screen as soon as any of it shows. */
const AVATAR_VIEWABILITY = { itemVisiblePercentThreshold: 1 };
function rowSignal(row: ListRow) {
  if (row.type === "accountTitle" || row.type === "accountHeader" || row.type === "accountEnd")
    return { unread: 0, attention: 0 };
  if (row.type === "accountPinned") {
    let unread = 0;
    for (const entry of row.chats) {
      const chat = entry.kind === "bot" ? entry.bot : entry.group;
      if (chat.unread) unread += 1;
    }
    return { unread, attention: 0 };
  }
  if (row.type === "accountChat") {
    const chat = row.chat.type === "bot" ? row.chat.bot : row.chat.group;
    return { unread: chat.unread ? 1 : 0, attention: 0 };
  }
  return inboxSignal(row);
}
export function InboxList({
  rows,
  renderItem,
  listHeader,
  headerKey,
  listEmpty,
  listFooter,
  sharing,
  inboxInsets,
  inboxLayoutWidth,
  nativeHeader,
  refreshing,
  refreshInbox,
  topBarRoom,
  bottomBarRoom,
}: {
  rows: ListRow[];
  renderItem: (info: { item: ListRow }) => ReactElement | null;
  listHeader?: ReactElement;
  headerKey?: string;
  listEmpty?: ReactElement;
  listFooter?: ReactElement;
  sharing: boolean;
  inboxInsets: { left: number; right: number };
  inboxLayoutWidth: number;
  nativeHeader: boolean;
  refreshing: boolean;
  refreshInbox: () => Promise<void>;
  topBarRoom: number;
  bottomBarRoom: number;
}) {
  const tokens = mobileTokens();
  const appearance = resolveMobileAppearance();
  const styles = useThemedStyles(createInboxStyles);
  const columnInsets = readableGutters(inboxLayoutWidth, inboxInsets);
  const topBarInset = useTopBarInset();
  const listRef = useRef<FlatList<ListRow>>(null);
  const jumpSignals = useSyncExternalStore(
    mobileLogoAvatarActivity.subscribe,
    useMemo(() => {
      let previous: ReturnType<typeof inboxSignal>[] = [];
      return () => {
        const next = rows.map(rowSignal);
        if (
          next.length !== previous.length ||
          next.some(
            (signal, index) =>
              signal.unread !== previous[index]?.unread ||
              signal.attention !== previous[index]?.attention,
          )
        )
          previous = next;
        return previous;
      };
    }, [rows]),
  );
  const jumpKeys = useMemo(() => rows.map(listRowKey), [rows]);
  const unreadJump = useUnreadJumpPills({
    signals: jumpSignals,
    keys: jumpKeys,
    listRef,
    topInset: nativeHeader ? topBarInset : topBarRoom,
    bottomInset: useContentBottomInset() + bottomBarRoom,
    restingOffset: nativeHeader ? -topBarInset : 0,
    enabled: !SWIPE_ROWS,
  });
  const [avatarViewport] = useState(createAvatarViewport);
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) =>
    avatarViewport.update(viewableItems.map((token) => token.key)),
  ).current;
  return (
    <>
      <AvatarViewportScope viewport={avatarViewport}>
        {/* iOS shows the inbox as one native list; other platforms keep the FlatList. */}
        {SWIPE_ROWS ? (
          <NativeInboxList<ListRow>
            data={rows}
            keyExtractor={listRowKey}
            renderItem={renderItem}
            isNativeRow={(item) =>
              item.type === "heading" ||
              item.type === "accountTitle" ||
              item.type === "pinned" ||
              item.type === "accountPinned" ||
              (!sharing &&
                (item.type === "bot" || item.type === "group" || item.type === "accountChat"))
            }
            header={listHeader}
            headerKey={headerKey}
            empty={listEmpty}
            footer={listFooter}
            sideInsets={inboxInsets}
            width={inboxLayoutWidth}
            avatarViewport={avatarViewport}
            onRefresh={refreshInbox}
            signals={jumpSignals}
            showJumpPills={!sharing && !refreshing && !inboxHasNoChats(rows)}
            topBar={topBarRoom}
            bottomBar={bottomBarRoom}
          />
        ) : (
          <FlatList<ListRow>
            ref={listRef}
            {...unreadJump.listProps}
            style={{ flex: 1 }}
            // Rows scrolled out of view freeze their avatars until they come back.
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={AVATAR_VIEWABILITY}
            data={rows}
            keyExtractor={listRowKey}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            indicatorStyle={appearance === "dark" ? "white" : "black"}
            contentContainerStyle={[
              styles.list,
              inboxListPadding(columnInsets, topBarRoom, bottomBarRoom),
            ]}
            contentInsetAdjustmentBehavior="automatic"
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => void refreshInbox()}
                progressViewOffset={topBarRoom}
                tintColor={native.secondaryLabel}
                colors={[tokens.mutedForeground]}
                progressBackgroundColor={tokens.muted}
              />
            }
            ListHeaderComponent={listHeader}
            ListEmptyComponent={listEmpty}
            ListFooterComponent={listFooter}
            renderItem={renderItem}
            initialNumToRender={12}
            maxToRenderPerBatch={10}
            windowSize={7}
          />
        )}
      </AvatarViewportScope>
      {SWIPE_ROWS || sharing || refreshing || inboxHasNoChats(rows) ? null : unreadJump.overlay}
    </>
  );
}
