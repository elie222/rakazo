import { ContextMenu, HStack, RNHostView, VStack } from "@expo/ui/swift-ui";
import { contentShape, frame, padding, shapes } from "@expo/ui/swift-ui/modifiers";
import { useContext } from "react";
import { NativeListRowContext } from "../native/native-list-row";
import { ChatMenuItems } from "./chat-menu-items.ios";
import type { ChatTileMenuProps, PinnedTileLayoutProps } from "./chat-tile-menu";
import { InboxChatPreview } from "./inbox-chat-preview";
import { PINNED_TILE_COLUMNS, PINNED_TILES_PADDING, pinnedTileWidth } from "./inbox-styles";

/** Keep the menu triggers in the list's SwiftUI host so the list can present them. */
export function PinnedTileLayout({ renderTiles }: PinnedTileLayoutProps) {
  const row = useContext(NativeListRowContext);
  if (!row?.width) return null;
  const tiles = renderTiles(pinnedTileWidth(row.width));
  const rows = [];
  for (let start = 0; start < tiles.length; start += PINNED_TILE_COLUMNS) {
    rows.push(
      <HStack key={tiles[start]?.key} spacing={0}>
        {tiles.slice(start, start + PINNED_TILE_COLUMNS)}
      </HStack>,
    );
  }
  return (
    <VStack
      spacing={0}
      modifiers={[
        ...row.modifiers,
        padding({ vertical: PINNED_TILES_PADDING.vertical }),
        frame({ width: row.width }),
      ]}
    >
      {rows}
    </VStack>
  );
}

/** A pinned tile with the system context menu its chat's inbox row has. */
export function ChatTileMenu({ preview, children, ...menu }: ChatTileMenuProps) {
  return (
    <ContextMenu modifiers={[contentShape(shapes.roundedRectangle({ cornerRadius: 16 }))]}>
      <ContextMenu.Trigger>
        <RNHostView matchContents>{children}</RNHostView>
      </ContextMenu.Trigger>
      <ContextMenu.Preview>
        <InboxChatPreview {...preview} />
      </ContextMenu.Preview>
      <ContextMenu.Items>
        <ChatMenuItems {...menu} />
      </ContextMenu.Items>
    </ContextMenu>
  );
}
